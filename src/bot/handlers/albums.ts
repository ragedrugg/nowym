import { bold, type FormatResult, format } from "yaebal";
import { getLogger } from "../../infra/logging.ts";
import { parseSearchQuery } from "../../infra/parsers.ts";
import { pluralTracks } from "../../infra/text.ts";
import { ProgressMessage } from "../../services/albums.ts";
import { type YandexClient, YandexUnavailableError } from "../../yandex/client.ts";
import { albumEmoji, albumTypeRu, LABELED_ALBUM_TYPES } from "../../yandex/metadata.ts";
import type { AlbumData } from "../../yandex/types.ts";
import type { Container } from "../container.ts";
import { cbData } from "../ctxutil.ts";
import {
  ALBUM_NOT_FOUND,
  ALBUM_NOUN,
  CB_CANCELLING,
  CB_FAILED,
  CB_NOT_YOUR_UPLOAD,
  CB_NOTHING_TO_CANCEL,
  CB_RETRYING,
  CB_TOO_LATE,
  CB_UPLOAD_BUSY,
  ERROR_RETRY,
  findingRelease,
  LOGIN_FIRST,
  NO_TRACKS,
  tooOften,
  UPLOAD_BUSY,
  uploadingTracks,
  YANDEX_DOWN,
} from "../texts.ts";
import { type ApiBot, type AppBot, tgUserOf } from "../types.ts";
import { startTrackUploadReply } from "./common.ts";

const log = getLogger("bot.albums");

function albumHeader(artist: string, title: string, metaLine: string, albumType: string): FormatResult {
  const head = format`${albumEmoji(albumType)} ${bold(`${artist} — ${title}`)}`;
  return metaLine ? format`${head}\n${metaLine}` : head;
}

/** общий поток выгрузки альбома и плейлиста: гейт → фетч → обложка → треки.
 *  Отличаются только фетчем и текстами — плейлист приходит той же AlbumData
 *  (buildPlaylistAlbumData), так что и мета-строку получает ту же. */
export async function startUpload(
  bot: ApiBot,
  chatId: number,
  userId: number,
  container: Container,
  /** им. падеж, он же вин.: «альбом» / «плейлист» — для «⏳ ищу …». */
  noun: string,
  notFoundText: FormatResult,
  fetch: (yandex: YandexClient) => Promise<AlbumData | null>,
): Promise<void> {
  // сначала токен (чтение, без побочных эффектов): незалогиненный не должен тратить
  // попытку лимита ради «войдите»
  const token = await container.resolveToken(userId);
  if (!token) {
    await bot.api.sendMessage({ chat_id: chatId, text: LOGIN_FIRST });
    return;
  }

  const [allowed, retryAfter] = container.downloadLimiter.check(userId);
  if (!allowed) {
    await bot.api.sendMessage({
      chat_id: chatId,
      text: tooOften(retryAfter),
    });
    return;
  }

  // слот занимаем до остальных await'ов — иначе две выгрузки подряд устроят гонку active
  if (!container.albumService.tryBegin(userId)) {
    await bot.api.sendMessage({
      chat_id: chatId,
      text: UPLOAD_BUSY,
    });
    return;
  }
  let handedOff = false;
  let progressMsg: ProgressMessage | null = null;
  try {
    const progress = await bot.api.sendMessage({ chat_id: chatId, text: findingRelease(noun) });
    progressMsg = new ProgressMessage(bot, chatId, progress.message_id);

    const yandex = await container.getYandexService(token, userId);
    const album = await fetch(yandex);

    if (!album) {
      await progressMsg.edit(notFoundText);
      return;
    }

    const trackCount = album.tracks.length;
    if (trackCount === 0) {
      await progressMsg.edit(format`${NO_TRACKS}`);
      return;
    }
    const metaParts = [album.year, album.label, pluralTracks(trackCount)].filter(Boolean) as string[];
    const typeKey = album.album_type.toLowerCase();
    if (LABELED_ALBUM_TYPES.has(typeKey)) {
      const typeLabel = albumTypeRu(album.album_type, trackCount);
      if (typeLabel) metaParts.unshift(typeLabel);
    }
    const metaLine = metaParts.join(", ");
    const caption = albumHeader(album.artist, album.title, metaLine, album.album_type);

    const coverBytes = await container.albumService.sendCover(chatId, album.cover_url, caption);
    await progressMsg.edit(uploadingTracks(caption, pluralTracks(trackCount)));

    handedOff = true; // дальше слот ведёт sendAlbumTracks (его finally чистит active)
    await container.albumService.sendAlbum({
      chatId,
      userId,
      albumData: album,
      progressMsg,
      yandex,
      coverBytes,
    });
  } catch (e) {
    if (e instanceof YandexUnavailableError && !handedOff) {
      // сбой Яндекса на поиске релиза — не «не найден» и не общая ошибка
      log.warning(`[${noun}] ${e.message} user=${userId}`);
      if (progressMsg) await progressMsg.edit(format`${YANDEX_DOWN}`).catch(() => {});
      return;
    }
    log.error(`[${noun}] ошибка user=${userId}: ${e}`);
    if (progressMsg) await progressMsg.edit(format`${ERROR_RETRY}`).catch(() => {});
  } finally {
    if (!handedOff) container.albumService.release(userId);
  }
}

/** зовут и из /start album_<id>, и из URL в личке. */
export async function startAlbumUpload(
  bot: ApiBot,
  chatId: number,
  userId: number,
  albumId: number,
  container: Container,
): Promise<void> {
  await startUpload(bot, chatId, userId, container, ALBUM_NOUN, format`${ALBUM_NOT_FOUND}`, (yandex) =>
    yandex.getAlbum(albumId, { strict: true }),
  );
}

export function registerAlbums(bot: AppBot, container: Container): void {
  // ссылки на альбом и трек; плейлист — отдельный матчер в playlists.ts.
  // on("message"), не hears: yaebal-hears матчит и edited_message/channel_post —
  // правка сообщения со ссылкой запускала бы выгрузку повторно (GramIO-hears = только message).
  bot.on("message", async (ctx, next) => {
    const parsed = parseSearchQuery(ctx.text ?? "");
    if (parsed.type !== "album_link" && parsed.type !== "track_link") return next();
    if (ctx.chat?.type !== "private") return;
    const from = ctx.from!;
    if (parsed.type === "album_link") {
      await startAlbumUpload(bot, ctx.chat.id, from.id, parsed.album_id, container);
    } else {
      await startTrackUploadReply(bot, ctx.chat.id, tgUserOf(from), String(parsed.track_id), container);
    }
  });

  bot.callbackQuery("cancel_album", async (ctx) => {
    const cancelled =
      ctx.message?.chat.id === ctx.from.id && container.albumService.cancel(ctx.from.id, ctx.message.message_id);
    await ctx.answer(cancelled ? CB_CANCELLING : CB_NOTHING_TO_CANCEL);
  });

  bot.callbackQuery(/^album_retry:/, async (ctx) => {
    const msgId = Number(cbData(ctx).split(":", 2)[1]);
    if (!ctx.message || ctx.message.message_id !== msgId || !Number.isSafeInteger(msgId)) {
      await ctx.answer({ text: CB_FAILED, show_alert: true });
      return;
    }

    // peek, не take: до всех проверок буфер не трогаем — иначе чужой тап (или
    // тап мимо владельца) сжирал бы retry чужого альбома без права на него.
    const peeked = container.albumService.peekRetry(ctx.message.chat.id, msgId);
    if (!peeked) {
      await ctx.answer({ text: CB_TOO_LATE, show_alert: true });
      return;
    }
    if (peeked.userId !== ctx.from.id) {
      await ctx.answer({ text: CB_NOT_YOUR_UPLOAD, show_alert: true });
      return;
    }

    const service = container.albumService;
    if (service.isActive(peeked.userId)) {
      await ctx.answer({ text: CB_UPLOAD_BUSY, show_alert: true });
      return;
    }
    const progressMsg = new ProgressMessage(bot, peeked.chatId, msgId);
    try {
      const token = await container.resolveToken(peeked.userId);
      if (!token) {
        await progressMsg.edit(format`${LOGIN_FIRST}`);
        return;
      }
      const yandex = await container.getYandexService(token, peeked.userId);
      // После сетевых await повторно проверяем именно эту попытку. До tryBegin больше нет await.
      if (service.peekRetry(peeked.chatId, msgId) !== peeked) {
        await ctx.answer({ text: CB_TOO_LATE, show_alert: true });
        return;
      }
      if (service.isActive(peeked.userId)) {
        await ctx.answer({ text: CB_UPLOAD_BUSY, show_alert: true });
        return;
      }
      service.popRetry(peeked.chatId, msgId);
      // тост — только когда повтор точно начнётся: иначе «повторяю…» без действия
      await ctx.answer(CB_RETRYING).catch(() => {});
      await service.retryFailed({ ...peeked, progressMsg, yandex });
    } catch (e) {
      log.warning(`[retry] user=${peeked.userId}: ${e}`);
      await progressMsg.edit(format`${ERROR_RETRY}`);
    }
  });

  log.debug("album-хендлеры зарегистрированы");
}
