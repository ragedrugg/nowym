/** Раз в час перезаливает пустышки старше 24ч в кэш-канал.
 *
 * Зависимости инъекцией: берём список протухших из cacheDb, ходим за CDN
 * под токеном любого живого юзера. */

import { createInterruptibleSleep } from "../infra/async.ts";
import { getLogger } from "../infra/logging.ts";
import type { CacheDb } from "../storage/cache.ts";
import type { UsersDb } from "../storage/users.ts";
import { losslessUrlPicker, type YandexClient } from "../yandex/client.ts";
import { buildTrackMetadata, enrichMetadataFromAlbum, trackIsTooLong } from "../yandex/metadata.ts";
import type { CacheMetadata, CacheService } from "./cache.ts";

const log = getLogger("services.stale");

const MAX_TOKEN_CANDIDATES = 5;

export interface StaleDeps {
  cacheDb: CacheDb;
  usersDb: UsersDb;
  cacheService: CacheService;
  /** расшифровать/обновить токен юзера. */
  resolveToken: (userId: number) => Promise<string | null>;
  /** получить YandexClient под токеном. */
  getYandexClient: (token: string, userId: number) => Promise<YandexClient>;
}

export class StaleRefresher {
  private stopped = false;
  private runPromise: Promise<void> | null = null;
  // будит спящий interval досрочно при stop() — иначе shutdown ждёт весь час.
  private readonly sleeper = createInterruptibleSleep();

  private deps: StaleDeps;
  // R7: потолок перекачек за прогон (STALE_REFRESH_LIMIT); 0 — фоновая задача выключена
  private readonly limit: number;

  constructor(deps: StaleDeps, limit = 50) {
    this.deps = deps;
    this.limit = Math.max(0, limit);
  }

  start(intervalMs = 3_600_000): void {
    if (this.runPromise !== null) return;
    if (this.limit === 0) {
      log.info("[stale] выключен (STALE_REFRESH_LIMIT=0)");
      return;
    }
    this.stopped = false;
    this.runPromise = this.runForever(intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.sleeper.wake();
    if (this.runPromise) await this.runPromise.catch(() => {});
    this.runPromise = null;
  }

  private async runForever(intervalMs: number): Promise<void> {
    while (!this.stopped) {
      await this.sleeper.sleep(intervalMs);
      if (this.stopped) break;
      try {
        await this.refreshOnce();
      } catch (e) {
        log.error(`[stale] ошибка: ${e}`);
      }
    }
  }

  async refreshOnce(): Promise<void> {
    if (this.limit === 0) return;
    log.info("[stale] проверка устаревших...");
    const stale = await this.deps.cacheDb.getStaleUncached(24, this.limit);
    if (stale.length === 0) {
      log.info("[stale] устаревших нет");
      return;
    }
    log.info(`[stale] нашёл ${stale.length} треков`);

    // за CDN ходим под токеном любого живого юзера: пробуем ограниченное число
    // кандидатов (свежие первыми), мёртвый/нерасшифровываемый токен не валит прогон
    const candidates = await this.deps.usersDb.candidateUserIds(MAX_TOKEN_CANDIDATES);
    if (candidates.length === 0) {
      log.warning("[stale] нет доступных токенов");
      return;
    }
    let yandex: YandexClient | null = null;
    for (const userId of candidates) {
      try {
        const token = await this.deps.resolveToken(userId);
        if (!token) {
          log.warning(`[stale] токен юзера ${userId} недоступен, пробую следующего`);
          continue;
        }
        yandex = await this.deps.getYandexClient(token, userId);
        break;
      } catch (e) {
        log.warning(
          `[stale] юзер ${userId}: токен не подошёл (${e instanceof Error ? e.name : "error"}), пробую следующего`,
        );
      }
    }
    if (yandex === null) {
      log.warning(`[stale] ни один из ${candidates.length} кандидатов не дал рабочий токен — прогон пропущен`);
      return;
    }
    let refreshed = 0;

    for (const entry of stale) {
      if (this.stopped) break; // shutdown — не начинаем ещё один тяжёлый докачивание
      const trackId = entry.track_id;
      const quality = entry.quality;
      try {
        if ((await this.refreshEntry(yandex, trackId, quality)) !== null) refreshed++;
      } catch (e) {
        log.warning(`[stale] ошибка трек ${trackId}: ${e}`);
        await this.deps.cacheDb.touchStale(trackId, quality).catch(() => {});
      }
    }
    log.info(`[stale] перезалито ${refreshed}/${stale.length}`);
  }

  /** одна пустышка: заливает вариант СВОЕГО тира (economy — ≤192, lossless —
   * get-file-info), иначе в тире окажется чужой файл. null — не вышло или тир
   * здесь не пересобирается; вызывающий двигает updated_at и идёт дальше. */
  private async refreshEntry(yandex: YandexClient, trackId: string, quality: string): Promise<string | null> {
    const touch = () => this.deps.cacheDb.touchStale(trackId, quality);

    // тиры эффектов (nightcore/speed/slow) собираются ffmpeg-трансформом в
    // inline/ensure.ts: обычная закачка подложила бы в тир оригинал без эффекта.
    if (quality !== "lossy" && quality !== "economy" && quality !== "lossless") {
      log.debug(`[stale] тир ${quality} трека ${trackId} собирается эффектом — пропуск`);
      await touch();
      return null;
    }

    const track = await yandex.getTrackById(Number(trackId));
    if (!track) {
      await touch();
      return null;
    }
    if (trackIsTooLong(track)) {
      log.debug(`[stale] трек ${trackId} длинный — пропуск`);
      await touch();
      return null;
    }
    let metadata: CacheMetadata = buildTrackMetadata(track);
    metadata = (await enrichMetadataFromAlbum(metadata, track, yandex)) as CacheMetadata;

    // lossless-тир: raw flac через get-file-info. Нет Plus/lossless-источника →
    // откладываем; фолбэка в lossy нет — mp3 в тире lossless и есть порча тира.
    if (quality === "lossless") {
      const ll = await yandex.getLosslessDownload(track);
      if (ll !== null) {
        const fileId = await this.deps.cacheService.downloadAndCacheTrack(
          trackId,
          losslessUrlPicker(ll, () => yandex.getLosslessDownload(track)),
          { ...metadata, codec: ll.codec, bitrate_kbps: ll.bitrate },
          ll.codec ?? "flac",
          quality,
        );
        if (fileId !== null) return fileId;
        log.warning(`[stale] lossless трека ${trackId} не залился — отложен`);
      }
      await touch();
      return null;
    }

    const info = await yandex.getBestDownloadInfo(track, quality === "economy" ? "economy" : "best");
    if (info === null) {
      await touch();
      return null;
    }
    metadata.codec = info.codec;
    metadata.bitrate_kbps = info.bitrateInKbps;
    // directLinkFromInfo(info), а не getDownloadUrl(track) — второй сам
    // внутри заново дёргает getBestDownloadInfo, т.е. до 4х round-trip'ов
    // за download-info на один трек вместо одного (см. albums.ts — там уже так).
    const fileId = await this.deps.cacheService.downloadAndCacheTrack(
      trackId,
      () => yandex.directLinkFromInfo(info),
      metadata,
      info.codec,
      quality,
    );
    if (fileId === null) {
      await touch();
      return null;
    }
    return fileId;
  }
}
