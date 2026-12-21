import { format, media, type User } from "yaebal";
import { getLogger } from "../../infra/logging.ts";
import { richCardOn } from "../../storage/settings.ts";
import { filterLrcLines, parseLrc } from "../../yandex/lrc.ts";
import { normalizeCoverUrl } from "../../yandex/media.ts";
import { buildCardMeta, formatTrackBasics } from "../../yandex/metadata.ts";
import type { CurrentTrack } from "../../yandex/ynison.ts";
import { senderHandleOf } from "../captions.ts";
import { buildCardImage, mintCardFileId } from "../cardBuilder.ts";
import type { Container } from "../container.ts";
import { startLogin, startMenu } from "../dialogs.ts";
import { nowPlayingMarkup } from "../markup.ts";
import { errText, isApiError, makeRichSend, richNowPlayingButtons, withRichButtons } from "../richMessage.ts";
import { say } from "../safeApi.ts";
import {
  ALREADY_SENDING,
  ERROR_RETRY,
  FINDING_PLAYING,
  FINDING_TRACK,
  groupHint,
  LOGIN_FIRST,
  NOTHING_PLAYING,
  privateHint,
  tooOften,
} from "../texts.ts";
import { type ApiBot, type AppBot, type TgUser, tgUserOf } from "../types.ts";
import { buildLyricsWidgetHtml, sendWidget } from "../widgets.ts";
import { startAlbumUpload } from "./albums.ts";
import { type CardPosition, sendTrackToChat } from "./inline/chat.ts";
import { startPlaylistUpload } from "./playlists.ts";

const log = getLogger("bot.common");

const START_ALBUM_RE = /^album_(\d+)$/;
const START_TRACK_RE = /^track_(\d+)$/;
// owner сам может содержать '_', поэтому kind — хвостовой _\d+ (жадный owner
// отдаёт ровно последнюю группу цифр). Точка в owner в payload не пролезает —
// телеграм разрешает только [A-Za-z0-9_-] (см. createPlaylistResult).
export const START_PLAYLIST_RE = /^playlist_([\w-]+)_(\d+)$/;

/** общий гейт для карточки и аудио: statusMsgId отличается у каждого вызывающего. */
async function checkLimitAndToken(
  bot: ApiBot,
  chatId: number,
  user: TgUser,
  container: Container,
  statusMsgId: number | null,
): Promise<string | null> {
  const [allowed, retryAfter] = container.downloadLimiter.check(user.id);
  if (!allowed) {
    await say(bot, chatId, statusMsgId, format`${tooOften(retryAfter)}`);
    return null;
  }
  const token = await container.resolveToken(user.id);
  if (!token) {
    await say(bot, chatId, statusMsgId, format`${LOGIN_FIRST}`);
    return null;
  }
  return token;
}

/** у владельца снимок уже живёт в памяти watcher'а — ходить за ним в Ynison
 * (редирект + ожидание первого фрейма, секунды) незачем. Остальным — как раньше. */
export async function currentTrackOf(
  container: Container,
  user: TgUser,
  token: string,
): Promise<Pick<CurrentTrack, "track" | "paused" | "duration_ms" | "progress_ms"> | null> {
  const watcher = container.npWatcher;
  if (watcher !== null && watcher.ownerId === user.id) return watcher.getCurrentSnapshot();
  const yandex = await container.getYandexService(token, user.id);
  return yandex.getCurrentTrack();
}

/** Ynison duration may lag during a track switch; catalog duration is authoritative. */
function trackDurationMs(track: CurrentTrack["track"], stateDurationMs: number): number {
  return track?.durationMs && track.durationMs > 0 ? track.durationMs : stateDurationMs;
}

/** защита от двойного тапа: у юзера одновременно идёт одна отправка трека/карточки. */
const busyUsers = new Set<number>();

async function withUserLock(
  bot: ApiBot,
  chatId: number,
  userId: number,
  statusMsgId: number | null,
  fn: () => Promise<void>,
): Promise<void> {
  if (busyUsers.has(userId)) {
    await say(bot, chatId, statusMsgId, format`${ALREADY_SENDING}`);
    return;
  }
  busyUsers.add(userId);
  try {
    await fn();
  } finally {
    busyUsers.delete(userId);
  }
}

/** лимит — общий с /np. */
export function renderNowPlaying(
  bot: ApiBot,
  chatId: number,
  user: TgUser,
  container: Container,
  statusMsgId: number | null,
): Promise<void> {
  return withUserLock(bot, chatId, user.id, statusMsgId, () =>
    renderNowPlayingLocked(bot, chatId, user, container, statusMsgId),
  );
}

async function renderNowPlayingLocked(
  bot: ApiBot,
  chatId: number,
  user: TgUser,
  container: Container,
  statusMsgId: number | null,
): Promise<void> {
  const token = await checkLimitAndToken(bot, chatId, user, container, statusMsgId);
  if (!token) return;

  try {
    const current = await currentTrackOf(container, user, token);
    const track = current?.track;
    if (!track) {
      await say(bot, chatId, statusMsgId, format`${NOTHING_PLAYING}`);
      return;
    }

    const [artist, title] = formatTrackBasics(track, "");
    const senderHandle = senderHandleOf(user);
    const settings = await container.getUserSettings(user.id);

    // нечисловой id (подкасты/аудиокниги) rich не умеет — обычная карточка
    if (richCardOn(settings) && /^\d+$/.test(String(track.id))) {
      // карточка+трек одним сообщением; лимит и токен уже проверены выше, позиция заморожена сейчас
      await sendTrackToChat({
        bot,
        chatId,
        userId: user.id,
        user,
        container,
        trackId: String(track.id),
        trackObj: track,
        token,
        statusMsgId,
        checkLimit: false,
        card: {
          progressMs: current?.progress_ms ?? 0,
          durationMs: trackDurationMs(track, current?.duration_ms ?? 0),
          paused: Boolean(current?.paused),
        },
      });
      return;
    }

    const image = await buildCardImage({
      bot,
      container,
      userId: user.id,
      token,
      coverUrl: normalizeCoverUrl(track.coverUri ?? "", "1000x1000"),
      title,
      artist,
      progressMs: current?.progress_ms ?? 0,
      durationMs: trackDurationMs(track, current?.duration_ms ?? 0),
      paused: Boolean(current?.paused),
      senderHandle,
      meta: buildCardMeta(track),
      settings,
    });

    const markup = nowPlayingMarkup(track.id!, container.botUsername);
    const card = richCardOn(settings)
      ? await mintCardFileId(bot, container.channelId, image, `np:${track.id}`).catch(() => null)
      : null;
    if (card) {
      try {
        // кнопки — блоком внутри rich_message; обычная клавиатура — только если API отказал
        await makeRichSend(bot, { kind: "chat", chatId })(
          withRichButtons(
            { blocks: [{ type: "photo", photo: { type: "photo", media: card.fileId } }] },
            richNowPlayingButtons(track.id!, container.botUsername),
          ),
        );
      } catch (e) {
        if (!isApiError(e) || ![400, 404].includes(Number((e as { code?: number }).code))) throw e;
        await bot.api.sendPhoto({ chat_id: chatId, photo: card.fileId, reply_markup: markup });
      } finally {
        card.release();
      }
    } else {
      await bot.api.sendPhoto({
        chat_id: chatId,
        photo: media.buffer(image, "now_playing.jpg"),
        reply_markup: nowPlayingMarkup(track.id!, container.botUsername),
      });
    }
    if (statusMsgId !== null) {
      try {
        await bot.api.deleteMessage({ chat_id: chatId, message_id: statusMsgId });
      } catch {
        /* ignore */
      }
    }
  } catch (e) {
    log.error(`[np] ошибка user=${user.id}: ${errText(e)}`);
    await say(bot, chatId, statusMsgId, format`${ERROR_RETRY}`);
  }
}

/** лимит общий с /np. */
export function sendCurrentTrack(
  bot: ApiBot,
  chatId: number,
  user: TgUser,
  container: Container,
  statusMsgId: number | null,
): Promise<void> {
  return withUserLock(bot, chatId, user.id, statusMsgId, () =>
    sendCurrentTrackLocked(bot, chatId, user, container, statusMsgId),
  );
}

async function sendCurrentTrackLocked(
  bot: ApiBot,
  chatId: number,
  user: TgUser,
  container: Container,
  statusMsgId: number | null,
): Promise<void> {
  const token = await checkLimitAndToken(bot, chatId, user, container, statusMsgId);
  if (!token) return;

  let current: Awaited<ReturnType<typeof currentTrackOf>>;
  try {
    current = await currentTrackOf(container, user, token);
  } catch (e) {
    log.error(`[current] ошибка user=${user.id}: ${errText(e)}`);
    await say(bot, chatId, statusMsgId, format`${ERROR_RETRY}`);
    return;
  }

  const track = current?.track;
  if (!track) {
    await say(bot, chatId, statusMsgId, format`${NOTHING_PLAYING}`);
    return;
  }

  await sendTrackToChat({
    bot,
    chatId,
    userId: user.id,
    user,
    card: {
      progressMs: current?.progress_ms ?? 0,
      durationMs: trackDurationMs(track, current?.duration_ms ?? 0),
      paused: Boolean(current?.paused),
    },
    container,
    trackId: String(track.id),
    trackObj: track,
    token,
    statusMsgId,
    checkLimit: false,
  });
}

/** ctx.from yaebal — сырой Bot API User (first_name); TgUser — camelCase. */
function ctxUser(ctx: { from?: User }): TgUser {
  if (!ctx.from) throw new Error("ctx.from отсутствует");
  return tgUserOf(ctx.from);
}

const isGroupChat = (type: string | undefined): boolean => type === "group" || type === "supergroup";

export function registerCommon(bot: AppBot, container: Container): void {
  bot.command("start", async (ctx) => {
    if (isGroupChat(ctx.chat?.type)) {
      await ctx.reply(groupHint(container.botUsername));
      return;
    }
    if (ctx.chat?.type !== "private") return;
    const user = ctxUser(ctx);
    const args = (ctx.payload ?? "").trim();
    if (args) {
      const ma = START_ALBUM_RE.exec(args);
      if (ma) {
        await startAlbumUpload(bot, ctx.chat.id, user.id, Number(ma[1]), container);
        return;
      }
      const mt = START_TRACK_RE.exec(args);
      if (mt) {
        await startTrackUploadReply(bot, ctx.chat.id, user, mt[1]!, container);
        return;
      }
      const mp = START_PLAYLIST_RE.exec(args);
      if (mp) {
        await startPlaylistUpload(bot, ctx.chat.id, user.id, mp[1]!, Number(mp[2]), container);
        return;
      }
      if (args === "login") {
        await startMenu(ctx, container, "main");
        if (!(await container.usersDb.getToken(user.id))) {
          await startLogin(ctx.dialog, bot, container, user.id);
        }
        return;
      }
    }
    await startMenu(ctx, container, "main");
  });

  bot.command("help", async (ctx) => {
    if (isGroupChat(ctx.chat?.type)) {
      await ctx.reply(groupHint(container.botUsername));
      return;
    }
    if (ctx.chat?.type !== "private") return;
    await startMenu(ctx, container, "help");
  });

  bot.command("settings", async (ctx) => {
    if (ctx.chat?.type !== "private") return;
    await startMenu(ctx, container, "settings");
  });

  bot.command("np", async (ctx) => {
    if (ctx.chat?.type !== "private") return;
    const status = await ctx.reply(format`${FINDING_PLAYING}`);
    await renderNowPlaying(bot, ctx.chat.id, ctxUser(ctx), container, status.message_id);
  });

  bot.command("lyrics", async (ctx) => {
    if (ctx.chat?.type !== "private") return;
    const user = ctxUser(ctx);
    const token = await container.resolveToken(user.id);
    if (!token) {
      await ctx.reply(format`${LOGIN_FIRST}`);
      return;
    }
    const status = await ctx.reply(format`${FINDING_PLAYING}`);
    try {
      const current = await currentTrackOf(container, user, token);
      const track = current?.track;
      if (!track?.id) {
        await say(bot, ctx.chat.id, status.message_id, format`${NOTHING_PLAYING}`);
        return;
      }
      const yandex = await container.getYandexService(token, user.id);
      const raw = await yandex.getTrackLyrics(track.id);
      const lines = raw ? filterLrcLines(parseLrc(raw)) : [];
      const [artist, title] = formatTrackBasics(track, "");

      // Reuse the normal download/cache path: the resulting Telegram audio is
      // the actual player; the widget is only the synchronized lyrics surface.
      await sendTrackToChat({
        bot,
        chatId: ctx.chat.id,
        userId: user.id,
        user,
        container,
        trackId: String(track.id),
        trackObj: track,
        token,
        statusMsgId: status.message_id,
      });
      await sendWidget(bot, {
        chat_id: ctx.chat.id,
        html: buildLyricsWidgetHtml(title, artist, lines, current?.progress_ms ?? 0),
        height: 480,
        caption: `${artist} — ${title}`,
        allow_queries: true,
        chat_data: JSON.stringify({ track_id: String(track.id) }),
      });
    } catch (e) {
      log.error(`[lyrics] ошибка user=${user.id}: ${errText(e)}`);
      await say(bot, ctx.chat.id, status.message_id, format`${ERROR_RETRY}`);
    }
  });
}

/** замыкающий обработчик: личка, обычный текст (не команда) — подсказка вместо тишины.
 *  Регистрировать ПОСЛЕ всех hears/command, иначе перехватит ссылки и команды. */
export function registerPrivateFallback(bot: AppBot, container: Pick<Container, "botUsername"> | null = null): void {
  bot.on("message", async (ctx, next) => {
    const text = ctx.text;
    if (ctx.chat?.type !== "private" || !text || text.startsWith("/") || ctx.via_bot) return next();
    await ctx.reply(privateHint(container?.botUsername ?? null));
  });
}

/** зовут и из /start track_<id>, и из ссылки на трек в личке. */
export function startTrackUploadReply(
  bot: ApiBot,
  chatId: number,
  user: TgUser,
  trackId: string,
  container: Container,
): Promise<void> {
  return withUserLock(bot, chatId, user.id, null, async () => {
    const status = await bot.api.sendMessage({ chat_id: chatId, text: format`${FINDING_TRACK}` });
    await sendTrackToChat({
      bot,
      chatId,
      userId: user.id,
      user,
      card: deepLinkCardPosition(container, user.id, trackId),
      container,
      trackId,
      statusMsgId: status.message_id ?? null,
    });
  });
}

export function deepLinkCardPosition(container: Container, userId: number, trackId: string): CardPosition {
  const watcher = container.npWatcher;
  if (watcher !== null && watcher.ownerId === userId) {
    const snap = watcher.getCurrentSnapshot();
    if (snap?.track && String(snap.track.id) === trackId) {
      return {
        progressMs: snap.progress_ms ?? 0,
        durationMs: trackDurationMs(snap.track, snap.duration_ms ?? 0),
        paused: Boolean(snap.paused),
      };
    }
  }
  return { progressMs: 0, durationMs: 0, paused: false };
}
