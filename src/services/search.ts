/** Поиск треков/альбомов → inline-результаты (yaebal InlineQueryResult).
 *
 * Кэширует Track-объекты в LRU (повторный выбор не дёргает api заново) и готовые
 * наборы результатов в TTLCache. */
import { InlineQueryResult, InputMessageContent } from "yaebal";
import { buildTrackCaption } from "../bot/captions.ts";
import { loadingMarkup, progressMarkup, trackMarkup } from "../bot/markup.ts";
import {
  ALBUM_TO_DM,
  albumResultText,
  albumResultTitle,
  BTN_DOWNLOADING,
  PLAYLIST_DESCRIPTION,
  PLAYLIST_SEND_LINK_HINT,
  PLAYLIST_TO_DM,
  playlistResultText,
  playlistResultTitle,
  searchTrackCount,
  TEXT_MEDIA_DESCRIPTION,
  textMediaBody,
  textMediaTitle,
  UNTITLED,
} from "../bot/texts.ts";
import { sleep } from "../infra/async.ts";
import { getLogger } from "../infra/logging.ts";
import type { LRUMap } from "../infra/lruMap.ts";
import type { TTLCache } from "../infra/memoryCache.ts";
import { DEEPLINK_OWNER_RE, parseSearchQuery } from "../infra/parsers.ts";
import { type YandexClient, YandexUnavailableError } from "../yandex/client.ts";
import { normalizeCoverUrl } from "../yandex/media.ts";
import { formatArtists } from "../yandex/metadata.ts";
import { detachClient, sharedTrackObjects } from "../yandex/sharedCaches.ts";
import type { YaAlbum, YaTrack } from "../yandex/types.ts";
import { albumUrl, playlistUrl } from "../yandex/urls.ts";
import type { CacheService } from "./cache.ts";

const log = getLogger("services.search");

// пул истории для пагинируемого «недавнего» в inline — фетчим раз и листаем из него.
const RECENT_POOL_SIZE = 48;
const RECENT_POOL_TTL_MS = 120_000;

export type InlineResult =
  | ReturnType<typeof InlineQueryResult.article>
  | ReturnType<typeof InlineQueryResult.audio>
  | ReturnType<typeof InlineQueryResult.cached.audio>;

interface TrackMeta {
  artistNames: string;
  duration: number;
  thumbUrl: string;
  albumName: string;
}

export class SearchService {
  // Track-объекты — общий на процесс LRU (sharedCaches.ts), а не 200 × на юзера
  private readonly trackObjects: LRUMap<string, YaTrack>;
  // короткоживущий кэш пула истории — чтобы листание inline-«недавнего» не дёргало API.
  private recentRequest?: Promise<YaTrack[]>;
  private recentPool: { tracks: YaTrack[]; at: number } | null = null;

  public yandexService: YandexClient;
  private resultsCache: TTLCache<InlineResult[]>;
  private cacheService: CacheService | null;
  private botUsername: string | null;
  private userId: number | null;

  constructor(
    yandexService: YandexClient,
    resultsCache: TTLCache<InlineResult[]>,
    cacheService: CacheService | null,
    botUsername: string | null,
    // resultsCache — container.trackCache, общий на всех пользователей (SearchService
    // хоть и per-user, кэш инжектится один и тот же). "недавнее" — приватная история
    // прослушиваний, без соли userId юзер B словил бы кэш юзера A по тому же ключу.
    userId: number | null = null,
    trackObjects: LRUMap<string, YaTrack> = sharedTrackObjects,
  ) {
    this.trackObjects = trackObjects;
    this.yandexService = yandexService;
    this.resultsCache = resultsCache;
    this.cacheService = cacheService;
    this.botUsername = botUsername;
    this.userId = userId;
  }

  cacheTrackObject(track: YaTrack): void {
    const id = String(track.id);
    // тот же трек уже лежит — не копируем заново (detach на каждом показе в inline)
    if (this.trackObjects.get(id) === undefined) this.trackObjects.set(id, detachClient(track));
  }

  getTrackObject(trackId: string): YaTrack | null {
    return this.trackObjects.get(trackId) ?? null;
  }

  private getTrackMeta(track: YaTrack): TrackMeta {
    const duration = track.durationMs ? Math.floor(track.durationMs / 1000) : 0;
    const album = track.albums && track.albums.length > 0 ? track.albums[0]! : null;
    return {
      artistNames: formatArtists(track.artists),
      duration,
      thumbUrl: normalizeCoverUrl(track.coverUri || ""),
      albumName: album?.title || "",
    };
  }

  async createInlineResultFromTrack(
    track: YaTrack,
    layout = "button",
    sendMode = "text_media",
    signal?: AbortSignal,
  ): Promise<InlineResult | null> {
    this.cacheTrackObject(track);
    const meta = this.getTrackMeta(track);
    if (sendMode === "deferred") return this.createTextMediaResult(track, meta);
    if (sendMode === "text_media") {
      // даже в режиме «текст → медиа»: если трек УЖЕ в кэше — сразу отдаём
      // аудио (не текст-пустышку), без аплоада. Текст-плейсхолдер остаётся
      // только для незакэшированных — там аплоад ленив, на chosen.
      if (this.cacheService) {
        const cached = await this.cacheService.cacheDb.get(String(track.id));
        if (cached && cached.is_cached) {
          return this.buildCachedAudioResult(
            String(track.id),
            cached.telegram_file_id,
            true,
            layout,
            cached.codec,
            cached.bitrate_kbps,
          );
        }
      }
      return this.createTextMediaResult(track, meta);
    }
    // прод всегда передаёт cacheService (container.ts); без него — только text_media
    if (!this.cacheService) throw new Error("SearchService без cacheService: доступен только text_media");
    return this.createCachedResult(track, meta, layout, signal);
  }

  /** Article «гружу X — Y», на choose заменяется на аудио через editMessageMedia. */
  private createTextMediaResult(track: YaTrack, meta: TrackMeta): InlineResult {
    const trackId = String(track.id);
    const artist = meta.artistNames;
    const title = (track.title || "").trim() || "—";
    const head = artist ? `${artist} — ${title}` : title;
    const result = InlineQueryResult.article(
      `tm:${trackId}`,
      textMediaTitle(head),
      InputMessageContent.text(textMediaBody(head), { link_preview_options: { is_disabled: true } }),
      {
        description: TEXT_MEDIA_DESCRIPTION,
        ...(meta.thumbUrl ? { thumbnail_url: meta.thumbUrl } : {}),
        // без reply_markup tg не отдаёт inline_message_id в chosen_inline_result
        reply_markup: progressMarkup(trackId, BTN_DOWNLOADING),
      },
    );
    this.temporary.add(result);
    return result;
  }

  private async createCachedResult(
    track: YaTrack,
    meta: TrackMeta,
    layout: string,
    signal?: AbortSignal,
  ): Promise<InlineResult> {
    const trackId = String(track.id);
    const cached = await this.cacheService!.cacheDb.get(trackId);
    const isCachedNow = Boolean(cached && cached.is_cached);
    const codec = isCachedNow ? (cached?.codec ?? null) : null;
    const bitrate = isCachedNow ? (cached?.bitrate_kbps ?? null) : null;

    let fileId: string;
    let cachedFlag = isCachedNow;
    if (cached) {
      fileId = cached.telegram_file_id;
    } else {
      const info = await this.cacheService!.getOrCacheTrack(
        trackId,
        meta.artistNames,
        track.title || "—",
        meta.thumbUrl,
        meta.duration,
        meta.albumName,
        signal,
      );
      fileId = info.telegram_file_id;
      cachedFlag = info.is_cached;
    }
    return this.buildCachedAudioResult(trackId, fileId, cachedFlag, layout, codec, bitrate);
  }

  private buildCachedAudioResult(
    trackId: string,
    fileId: string,
    isCached: boolean,
    layout: string,
    codec: string | null,
    bitrateKbps: number | null,
  ): InlineResult {
    if (isCached) {
      if (layout === "none") return InlineQueryResult.cached.audio(trackId, fileId);
      if (layout === "text")
        return InlineQueryResult.cached.audio(trackId, fileId, {
          caption: buildTrackCaption(trackId, codec, bitrateKbps),
        });
      if (layout === "both")
        return InlineQueryResult.cached.audio(trackId, fileId, {
          caption: buildTrackCaption(trackId, codec, bitrateKbps),
          reply_markup: trackMarkup(trackId, true),
        });
      return InlineQueryResult.cached.audio(trackId, fileId, { reply_markup: trackMarkup(trackId, true) });
    }
    // пустышка — кнопка нужна всегда (юзер видит прогресс)
    const result = InlineQueryResult.cached.audio(`tm:${trackId}`, fileId, { reply_markup: loadingMarkup(trackId) });
    this.temporary.add(result);
    return result;
  }

  // Только реально построенные аудио: повторное чтение БД после сборки и дороже,
  // и может принять уже заменённую в БД пустышку за готовое аудио.
  private readonly temporary = new WeakSet<InlineResult>();

  private cacheable(results: InlineResult[], expected: number): boolean {
    return results.length >= expected && results.every((r) => !this.temporary.has(r));
  }

  private createAlbumResult(album: YaAlbum): InlineResult | null {
    if (!this.botUsername) return null;
    const albumId = album.id;
    if (albumId === undefined || albumId === null) return null;
    const title = album.title || UNTITLED;
    const artistNames = formatArtists(album.artists);
    const trackCount = album.trackCount || 0;
    const year = album.year || "";
    const thumbUrl = normalizeCoverUrl(album.coverUri || "", "200x200");

    const suffixParts: string[] = [];
    if (year) suffixParts.push(String(year));
    if (trackCount) suffixParts.push(searchTrackCount(trackCount));
    const suffix = suffixParts.join(", ");

    const head = `${artistNames} — ${title}`;
    const albumLink = albumUrl(albumId);
    const text = albumResultText(head, suffix, albumLink);

    const deepLink = `https://t.me/${this.botUsername}?start=album_${albumId}`;
    return InlineQueryResult.article(`album:${albumId}`, albumResultTitle(title), InputMessageContent.text(text), {
      description: artistNames + (suffix ? `, ${suffix}` : ""),
      ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
      reply_markup: { inline_keyboard: [[{ text: ALBUM_TO_DM, url: deepLink }]] },
    });
  }

  /** плейлист — статья с кнопкой deep-link'а, как у альбома. */
  private createPlaylistResult(
    owner: string,
    kind: number,
    pl: { title: string; coverUri: string; trackCount: number },
  ): InlineResult | null {
    if (!this.botUsername) return null;
    // payload deep-link'а телеграм принимает только из [A-Za-z0-9_-], а owner
    // бывает с точкой — такому плейлисту статья без кнопки, с подсказкой про личку
    // (ссылка в личке выгружается: PLAYLIST_URL_RE пускает точку).
    const deepLinkable = DEEPLINK_OWNER_RE.test(owner);

    const title = pl.title || UNTITLED;
    const suffix = pl.trackCount ? searchTrackCount(pl.trackCount) : "";
    const link = playlistUrl(owner, kind);
    const text = playlistResultText(title, suffix, link);
    const thumbUrl = normalizeCoverUrl(pl.coverUri, "200x200");

    if (!deepLinkable) {
      const hint = PLAYLIST_SEND_LINK_HINT;
      return InlineQueryResult.article(
        `playlist:${owner}:${kind}`,
        playlistResultTitle(title),
        InputMessageContent.text(text),
        {
          description: suffix ? `${suffix} · ${hint}` : hint,
          ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
        },
      );
    }
    // owner может содержать '_', поэтому kind якорится хвостовым _\d+$ (см. START_PLAYLIST_RE)
    const deepLink = `https://t.me/${this.botUsername}?start=playlist_${owner}_${kind}`;
    return InlineQueryResult.article(
      `playlist:${owner}:${kind}`,
      playlistResultTitle(title),
      InputMessageContent.text(text),
      {
        description: suffix || PLAYLIST_DESCRIPTION,
        ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
        reply_markup: { inline_keyboard: [[{ text: PLAYLIST_TO_DM, url: deepLink }]] },
      },
    );
  }

  async searchAndCreateResults(
    query: string,
    // без дефолта: undefined должен доехать до searchTracks, где сработает
    // фолбэк на MAX_SEARCH_RESULTS (дефолт-параметр подменял бы его раньше).
    maxResults?: number,
    layout = "button",
    sendMode = "text_media",
    signal?: AbortSignal,
    tracksOnly = false,
  ): Promise<InlineResult[]> {
    try {
      const cacheKey = JSON.stringify(["search", this.userId, layout, sendMode, tracksOnly, query, maxResults]);
      const cachedRes = this.resultsCache.get(cacheKey);
      if (cachedRes) {
        log.debug(`кэш HIT: ${JSON.stringify(query)}`);
        return cachedRes.slice(); // копия: вызывающий вставляет карточки в массив, общий кэш мутировать нельзя
      }

      const parsed = parseSearchQuery(query);
      let results: InlineResult[] = [];
      let complete = true;

      if (parsed.type === "track_link") {
        const track = await this.yandexService.getTrackById(parsed.track_id, { strict: true });
        if (track) {
          const r = await this.safeCreateTrack(track, layout, sendMode, signal);
          if (r) {
            results.push(r);
          }
        }
      } else if (parsed.type === "album_link") {
        const album = await this.yandexService.getAlbumShort(parsed.album_id, { strict: true });
        if (album) {
          const r = this.createAlbumResult(album);
          if (r) results.push(r);
        }
      } else if (parsed.type === "playlist_link" || parsed.type === "playlist_uuid_link") {
        const ref =
          parsed.type === "playlist_link"
            ? { owner: parsed.owner, kind: parsed.kind }
            : await this.yandexService.resolvePlaylistUuid(parsed.uuid, { strict: true });
        const pl = ref ? await this.yandexService.getPlaylistShort(ref.owner, ref.kind, { strict: true }) : null;
        if (ref && pl) {
          const r = this.createPlaylistResult(ref.owner, ref.kind, pl);
          if (r) results.push(r);
        }
      } else if (parsed.type === "search") {
        // tracksOnly — для поиска по строке лирики (" ...): нужен только трек,
        // альбомы тут шум.
        const [tracks, albums] = await Promise.all([
          this.yandexService.searchTracks(query, maxResults, { strict: true }),
          tracksOnly ? Promise.resolve([] as YaAlbum[]) : this.yandexService.searchAlbums(query, 2),
        ]);
        const trackResults =
          tracks.length > 0 ? await this.createTrackResultsParallel(tracks, layout, sendMode, signal) : [];
        const albumResults = albums.map((a) => this.createAlbumResult(a)).filter((r): r is InlineResult => r !== null);
        results = [...trackResults, ...albumResults]; // альбомы вторым блоком
        complete = trackResults.length === tracks.length;
      } else if (parsed.type === "empty") {
        const current = await this.yandexService.getCurrentTrack();
        if (current.track) {
          const r = await this.safeCreateTrack(current.track, layout, sendMode, signal);
          if (r) results.push(r);
        }
      }

      if (results.length > 0 && parsed.type !== "empty" && this.cacheService && !signal?.aborted) {
        const cacheable = complete && this.cacheable(results, 1);
        if (cacheable) this.resultsCache.set(cacheKey, results.slice(), 300);
      }
      log.debug(`создано ${results.length} результатов: ${JSON.stringify(query)}`);
      return results;
    } catch (e) {
      // сбой Яндекса — не «не найдено»: пусть inline покажет «Яндекс не отвечает»
      if (e instanceof YandexUnavailableError) throw e;
      log.error(`ошибка поиска ${JSON.stringify(query)}: ${e}`);
      return [];
    }
  }

  /** пагинированный поиск треков для inline. offset = "ypage:within"
   * (ypage — страница Яндекса, within — сдвиг внутри неё). Возвращает окно
   * результатов + next_offset ("" = конец). Дорогой шаг (аплоад пустышек) —
   * только для текущего окна; страница Яндекса дешева, фетчим её каждый раз
   * (нужна для расчёта next_offset), а собранное окно кэшируем. */
  async searchTracksPaged(
    query: string,
    offset: string,
    pageSize: number,
    layout: string,
    sendMode: string,
    signal?: AbortSignal,
  ): Promise<{ results: InlineResult[]; nextOffset: string }> {
    const [ypageStr, withinStr] = offset.split(":");
    const ypage = Math.max(0, parseInt(ypageStr || "0", 10) || 0);
    const within = Math.max(0, parseInt(withinStr || "0", 10) || 0);

    const { tracks, total, perPage } = await this.yandexService.searchTracksPage(query, ypage, { strict: true });
    const slice = tracks.slice(within, within + pageSize);

    const cacheKey = JSON.stringify(["paged", layout, sendMode, slice.map((t) => t.id)]);
    const hit = this.resultsCache.get(cacheKey);
    let results = hit ? hit.slice() : undefined;
    if (!results) {
      results = slice.length > 0 ? await this.createTrackResultsParallel(slice, layout, sendMode, signal) : [];
      if (results.length > 0 && this.cacheService && !signal?.aborted) {
        const cacheable = this.cacheable(results, slice.length);
        if (cacheable) this.resultsCache.set(cacheKey, results.slice(), 300);
      }
    }

    const nextWithin = within + pageSize;
    let nextOffset = "";
    if (nextWithin < tracks.length) {
      nextOffset = `${ypage}:${nextWithin}`;
    } else if (perPage > 0 && (ypage + 1) * perPage < total) {
      nextOffset = `${ypage + 1}:0`;
    }
    return { results, nextOffset };
  }

  /** пул недавнего (история) с коротким кэшем — листание не дёргает API каждую страницу. */
  private async getRecentPool(): Promise<YaTrack[]> {
    const now = Date.now();
    if (this.recentPool && now - this.recentPool.at < RECENT_POOL_TTL_MS) return this.recentPool.tracks;
    this.recentRequest ??= this.yandexService
      .getRecentTracks(RECENT_POOL_SIZE)
      .then((tracks) => {
        this.recentPool = { tracks, at: Date.now() };
        return tracks;
      })
      .finally(() => {
        this.recentRequest = undefined;
      });
    return this.recentRequest;
  }

  /** недавнее с пагинацией для inline. offset = "within" (целое смещение в пуле).
   * Возвращает окно результатов + next_offset ("" = конец). Окна кэшируются. */
  async recentResultsPaged(
    offset: string,
    pageSize: number,
    layout: string,
    sendMode: string,
    signal?: AbortSignal,
  ): Promise<{ results: InlineResult[]; nextOffset: string }> {
    const within = Math.max(0, parseInt(offset || "0", 10) || 0);
    const pool = await this.getRecentPool();
    const slice = pool.slice(within, within + pageSize);

    const cacheKey = JSON.stringify(["recent", this.userId, layout, sendMode, slice.map((t) => t.id)]);
    const hit = this.resultsCache.get(cacheKey);
    let results = hit ? hit.slice() : undefined;
    if (!results) {
      results = slice.length > 0 ? await this.createTrackResultsParallel(slice, layout, sendMode, signal) : [];
      if (results.length > 0 && this.cacheService && !signal?.aborted) {
        const cacheable = this.cacheable(results, slice.length);
        if (cacheable) this.resultsCache.set(cacheKey, results.slice(), 120);
      }
    }

    const nextWithin = within + pageSize;
    const nextOffset = nextWithin < pool.length ? String(nextWithin) : "";
    return { results, nextOffset };
  }

  private async createTrackResultsParallel(
    tracks: YaTrack[],
    layout: string,
    sendMode: string,
    signal?: AbortSignal,
  ): Promise<InlineResult[]> {
    // 6с — запас на 1-2 send_audio (создание пустышек); inline window ~10с
    const out: (InlineResult | null)[] = new Array(tracks.length).fill(null);
    // локальная отмена: гонка истекла / внешний таймаут → проигравшие задачи
    // бросают работу до аплоада пустышки, чтобы не было осиротевших send_audio
    const localAc = new AbortController();
    const combined = signal ? AbortSignal.any([signal, localAc.signal]) : localAc.signal;
    const tasks = tracks.map((t, i) =>
      this.safeCreateTrack(t, layout, sendMode, combined).then((r) => {
        out[i] = r;
      }),
    );
    await Promise.race([Promise.allSettled(tasks), sleep(6000, combined)]);
    localAc.abort();
    return out.filter((r): r is InlineResult => r !== null);
  }

  private async safeCreateTrack(
    track: YaTrack,
    layout: string,
    sendMode: string,
    signal?: AbortSignal,
  ): Promise<InlineResult | null> {
    if (signal?.aborted) return null;
    try {
      const r = await this.createInlineResultFromTrack(track, layout, sendMode, signal);
      // отменили на полпути (аплоад пустышки пропущен → fileId пустой) — отбрасываем
      return signal?.aborted ? null : r;
    } catch (e) {
      log.warning(`не вышло сделать результат для трека ${track.id}: ${e}`);
      return null;
    }
  }
}
