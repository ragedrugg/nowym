/** Реализация TelegramSender (services/cache.ts) поверх yaebal bot.api.
 *
 * Канало-привязанная отправка вынесена в отдельный адаптер; 429-флуд берёт
 * на себя локальный floodRetry (см. ниже). */
import { openAsBlob } from "node:fs";
import { media } from "yaebal";
import { floodRetry } from "../infra/floodRetry.ts";
import { getLogger } from "../infra/logging.ts";
import type { AudioPayload, SendAudioOpts, SentAudio, TelegramSender } from "../services/cache.ts";
import { getSettings } from "../settings.ts";
import type { ApiBot } from "./types.ts";

const log = getLogger("bot.telegram_sender");

const FLOOD_ATTEMPTS = 3;

// 429-флуд берёт на себя общий floodRetry (infra/floodRetry.ts). build ОБЯЗАН
// пересоздавать payload на каждой попытке: media одноразов.
const flood = <T>(build: () => Promise<T>): Promise<T> =>
  floodRetry(build, {
    attempts: FLOOD_ATTEMPTS,
    onWait: (ra, attempt) => log.warning(`flood 429: ждём ${ra}s (попытка ${attempt}/${FLOOD_ATTEMPTS})`),
  });

export class ChannelSender implements TelegramSender {
  private bot: ApiBot;
  private channelId: string;

  constructor(bot: ApiBot, channelId: string) {
    this.bot = bot;
    this.channelId = channelId;
  }

  async sendAudioToChannel(audio: AudioPayload, opts: SendAudioOpts): Promise<SentAudio> {
    if (!Buffer.isBuffer(audio)) {
      const { BOT_API_BASE_URL, API_TOKEN } = getSettings();
      const base = (BOT_API_BASE_URL || "https://api.telegram.org").replace(/\/+$/, "").replace(/\/bot$/, "");
      return sendFile(`${base}/bot${API_TOKEN}/sendAudio`, this.channelId, audio.path, opts);
    }
    const msg = await flood(() =>
      this.bot.api.sendAudio({
        chat_id: this.channelId,
        audio: media.buffer(audio, opts.filename),
        title: opts.title,
        performer: opts.performer,
        duration: opts.duration,
        ...(opts.thumbnail ? { thumbnail: media.buffer(opts.thumbnail, "cover.jpg") } : {}),
      }),
    );
    // FLAC официально не audio — telegram может вернуть его как document.
    // Берём file_id из любого подходящего поля, чтобы не потерять загрузку.
    const fileId = msg.audio?.file_id ?? msg.document?.file_id ?? "";
    if (!msg.audio && msg.document) log.warning(`канал вернул document, не audio (${opts.filename})`);
    return { fileId, messageId: msg.message_id };
  }

  async deleteChannelMessage(messageId: number): Promise<void> {
    try {
      await this.bot.api.deleteMessage({ chat_id: this.channelId, message_id: messageId });
    } catch (e) {
      log.debug(`не вышло удалить msg=${messageId} из канала: ${e}`);
    }
  }
}

// media.stream() в yaebal 0.2.6 материализует весь поток. Node FormData читает file-backed Blob по частям.
export function sendFile(url: string, channelId: string, path: string, opts: SendAudioOpts): Promise<SentAudio> {
  return flood(async () => {
    const body = new FormData();
    body.set("chat_id", channelId);
    body.set("title", opts.title);
    body.set("performer", opts.performer);
    body.set("duration", String(opts.duration));
    body.set("audio", await openAsBlob(path, { type: "application/octet-stream" }), opts.filename);
    if (opts.thumbnail)
      body.set("thumbnail", new Blob([new Uint8Array(opts.thumbnail)], { type: "image/jpeg" }), "cover.jpg");
    const res = await fetch(url, { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(480000) });
    const data = (await res.json()) as {
      ok: boolean;
      error_code?: number;
      parameters?: { retry_after?: number };
      result?: { audio?: { file_id: string }; document?: { file_id: string }; message_id: number };
    };
    if (res.status === 429 || data.error_code === 429)
      throw Object.assign(Error("Telegram 429"), { parameters: { retry_after: data.parameters?.retry_after ?? 1 } });
    if (!res.ok || !data.ok || !data.result) throw Error(`Telegram sendAudio HTTP ${res.status}`);
    return {
      fileId: data.result.audio?.file_id ?? data.result.document?.file_id ?? "",
      messageId: data.result.message_id,
    };
  });
}
