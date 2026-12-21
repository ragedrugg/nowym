/** Rich-оформление на границе с Bot API: текст/медиа → rich_message, кнопки → блок
 * `buttons` внутри него (inline-клавиатур у rich-сообщений нет). Без состояния БД:
 * настройка юзера приходит предикатом (richForChat) или скоупом (richUiScope). */
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  TelegramCopyTextButton as CopyTextButton,
  TelegramInputRichBlock,
  TelegramInputRichBlockButtons,
  TelegramInputRichMessage,
  TelegramLoginUrl as LoginUrl,
  TelegramMessageEntity as MessageEntity,
  TelegramRichMessageButton,
  TelegramRichText,
  TelegramSwitchInlineQueryChosenChat as SwitchInlineQueryChosenChat,
  TelegramWebAppInfo as WebAppInfo,
} from "@gramio/types";
import { type Bot, FormattableMap, TelegramError } from "gramio";
import { LRUMap } from "../infra/lruMap.ts";
import { getLogger } from "../infra/logging.ts";
import { emojiForIcon } from "./iconSet.ts";

const log = getLogger("bot.richui");

// В типах GramIO пропущены строка и массив из определения RichText в Bot API.
type Wire<T> = [T] extends [TelegramRichText] ? RichText : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
type RichText =
  | string
  | RichText[]
  | {
      type: TelegramRichText["type"];
      text?: RichText;
      url?: string;
      username?: string;
      bot_command?: string;
      custom_emoji_id?: string;
      alternative_text?: string;
    };
type InputRichBlock = Wire<TelegramInputRichBlock>;
type InputRichBlockButtons = Wire<TelegramInputRichBlockButtons>;
type InputRichMessage = Wire<TelegramInputRichMessage>;
type RichMessageButton = Wire<TelegramRichMessageButton>;
export type { InputRichBlock, InputRichBlockButtons, InputRichMessage, RichMessageButton };

// На границе GramIO уже раскрыл FormattableString в текст и UTF-16 offsets.
export function uiBlocks(text: string, entities: MessageEntity[] = [], caption = false): InputRichBlock[] | null {
  if (
    entities.some(
      (e) =>
        ![
          "blockquote",
          "bold",
          "italic",
          "code",
          "text_link",
          "url",
          "bot_command",
          "mention",
          "custom_emoji",
          "spoiler",
          "strikethrough",
          "underline",
        ].includes(e.type),
    )
  )
    return null;
  const inline = (start: number, end: number): RichText => {
    const spans = entities.filter((e) => e.offset < end && e.offset + e.length > start);
    const points = [
      ...new Set([
        start,
        end,
        ...spans.flatMap((e) => [Math.max(start, e.offset), Math.min(end, e.offset + e.length)]),
      ]),
    ].sort((a, b) => a - b);
    return points.slice(1).map((right, i) => {
      const left = points[i]!;
      let part: RichText = text.slice(left, right);
      for (const e of spans) {
        if (e.offset > left || e.offset + e.length < right) continue;
        switch (e.type) {
          case "bold":
          case "italic":
          case "code":
          case "spoiler":
          case "underline":
          case "strikethrough":
            part = { type: e.type, text: part };
            break;
          case "bot_command":
            part = {
              type: e.type,
              text: part,
              bot_command: text.slice(e.offset, e.offset + e.length).replace(/^\//, ""),
            };
            break;
          case "mention":
            part = { type: e.type, text: part, username: text.slice(e.offset, e.offset + e.length).replace(/^@/, "") };
            break;
          case "url":
          case "text_link":
            part = { type: "url", url: e.url ?? text.slice(e.offset, e.offset + e.length), text: part };
            break;
          case "custom_emoji":
            if (e.custom_emoji_id)
              part = {
                type: "custom_emoji",
                custom_emoji_id: e.custom_emoji_id,
                alternative_text: text.slice(left, right),
              };
            break;
        }
      }
      return part;
    });
  };
  const blocks: InputRichBlock[] = [];
  const settings = /^(⚙️ настройки|🎧 трек|🖼 карточка|✨ оформление)\n/.test(text);
  const help = text.startsWith("🎵 что я умею\n");
  const health = text.startsWith("📊 статус\n");
  const table = (rows: RichText[][]): InputRichBlock =>
    ({
      type: "table",
      is_compact: true,
      is_striped: true,
      cells: rows.map((row) =>
        row.map((text, i) => ({ text: text as never, align: i ? "right" : "left", valign: "middle" })),
      ),
    }) as InputRichBlock;
  for (const section of text.matchAll(/[^\n]+(?:\n[^\n]+)*/g)) {
    const lines = Array.from(section[0].matchAll(/[^\n]+/g), (m) => ({
      value: m[0],
      start: section.index + m.index,
      end: section.index + m.index + m[0].length,
    }));
    const first = lines[0]!;
    const title =
      help ||
      ((settings || health) && !first.value.includes(": ")) ||
      (!caption &&
        !blocks.length &&
        (first.value === "👋 привет" || entities.some((e) => e.type === "bold" && e.offset < first.end)));
    const body: InputRichBlock[] = [];
    if (title) lines.shift();
    const separator = settings || health ? ": " : " — ";
    if (
      (settings ||
        health ||
        (lines.length >= 2 && lines.every((l) => entities.some((e) => e.type === "bold" && e.offset === l.start)))) &&
      lines.length &&
      lines.every((l) => l.value.includes(separator))
    ) {
      body.push(
        table(
          lines.map((l) => {
            const idx = l.start + l.value.indexOf(separator);
            return [inline(l.start, idx), inline(idx + separator.length, l.end)];
          }),
        ),
      );
    } else {
      for (const l of lines) {
        const progress = /^([▓░]{16}) (\d+\/\d+), за (.+)$/.exec(l.value);
        if (progress) {
          body.push(
            { type: "paragraph", text: inline(l.start, l.start + 16) },
            table([
              [text.startsWith("📨 рассылка") ? "обработано" : "отправлено", progress[2]!],
              ["время", progress[3]!],
            ]),
          );
          continue;
        }
        const stats = /^✅ (\d+) · ❌ (\d+) · 🚫 заблокировали (\d+)$/.exec(l.value);
        if (stats) {
          body.push(
            table([
              ["доставлено", stats[1]!],
              ["ошибки", stats[2]!],
              ["недоступны", stats[3]!],
            ]),
          );
          continue;
        }
        const paragraph = { type: "paragraph", text: inline(l.start, l.end) } as const;
        if (entities.some((e) => e.type === "blockquote" && e.offset <= l.start && e.offset + e.length > l.start)) {
          if (!help) {
            body.push({ type: "blockquote", blocks: [paragraph] });
            continue;
          }
          const last = body.at(-1);
          if (last?.type === "list") last.items.push({ blocks: [paragraph] });
          else body.push({ type: "list", items: [{ blocks: [paragraph] }] });
        } else body.push(paragraph);
      }
    }
    if (first.value === "❌ не вышло отправить:" && lines.length > 1) {
      blocks.push({ type: "details", summary: first.value, blocks: body.slice(1) });
      continue;
    }
    if (help && blocks.length && body.length) {
      blocks.push({ type: "details", summary: first.value, blocks: body });
      continue;
    }
    if (title) blocks.push({ type: "heading", size: blocks.length ? 4 : 2, text: inline(first.start, first.end) });
    blocks.push(...body);
  }
  return blocks.length ? blocks : null;
}

// На этой границе фреймворк уже сериализовал форматирование и клавиатуры.
interface MediaFields {
  type?: string;
  media?: string;
  caption?: string;
  caption_entities?: MessageEntity[];
  parse_mode?: string;
}
interface Result extends MediaFields {
  id?: string;
  reply_markup?: unknown;
  audio_file_id?: string;
  input_message_content?: { message_text?: string; entities?: MessageEntity[]; parse_mode?: string };
}
interface Params extends Omit<MediaFields, "media"> {
  results?: Result[];
  media?: MediaFields;
  chat_id?: string | number;
  message_id?: number;
  inline_message_id?: string;
  reply_markup?: unknown;
  audio?: string;
  photo?: string;
  text?: string;
  entities?: MessageEntity[];
  rich_message?: InputRichMessage;
  link_preview_options?: { is_disabled?: boolean };
}

function mediaBlocks(m: MediaFields): InputRichBlock[] | null {
  if (typeof m.media !== "string" || !m.media || m.media.startsWith("attach://") || m.parse_mode) return null;
  const tail = m.caption ? uiBlocks(m.caption, m.caption_entities, true) : [];
  if (!tail) return null;
  if (m.type === "audio") return [{ type: "audio", audio: { type: "audio", media: m.media } }, ...tail];
  if (m.type === "photo") return [{ type: "photo", photo: { type: "photo", media: m.media } }, ...tail];
  return null;
}

// ───────────────────────── кнопки ─────────────────────────

/** inline-клавиатура с провода: фреймворк уже собрал ряды и раскрыл декор кнопок
 * (у yaebal `icon` → `icon_custom_emoji_id`, `style`). */
interface WireButton {
  text: string;
  callback_data?: string;
  url?: string;
  icon_custom_emoji_id?: string;
  style?: string;
  web_app?: WebAppInfo;
  login_url?: LoginUrl;
  switch_inline_query?: string;
  switch_inline_query_current_chat?: string;
  switch_inline_query_chosen_chat?: SwitchInlineQueryChosenChat;
  copy_text?: CopyTextButton;
}

/** rich-кнопка из кнопки inline-клавиатуры; null — тип, которого rich не знает
 * (pay, callback_game): такую клавиатуру оставляем в запросе как есть. */
export function richButton(b: WireButton): RichMessageButton | null {
  const icon = b.icon_custom_emoji_id;
  const text: RichText = icon
    ? [{ type: "custom_emoji", custom_emoji_id: icon, alternative_text: emojiForIcon(icon) || "•" }, ` ${b.text}`]
    : b.text;
  // «link» у rich-кнопок разрешён только callback-кнопкам: стиль url-кнопки не переносим
  const style = b.callback_data !== undefined && b.style ? (b.style as RichMessageButton["style"]) : undefined;
  const base = { text, ...(style ? { style } : {}) };
  if (b.callback_data !== undefined) return { ...base, callback_data: b.callback_data };
  if (b.url !== undefined) return { ...base, url: b.url };
  if (b.web_app !== undefined) return { ...base, web_app: b.web_app };
  if (b.login_url !== undefined) return { ...base, login_url: b.login_url };
  if (b.switch_inline_query !== undefined) return { ...base, switch_inline_query: b.switch_inline_query };
  if (b.switch_inline_query_current_chat !== undefined)
    return { ...base, switch_inline_query_current_chat: b.switch_inline_query_current_chat };
  if (b.switch_inline_query_chosen_chat !== undefined) return { ...base, switch_inline_query_chosen_chat: b.switch_inline_query_chosen_chat };
  if (b.copy_text !== undefined) return { ...base, copy_text: b.copy_text };
  return null;
}

/** reply_markup → rich-кнопки (ряд клавиатуры = блок buttons). rest — что остаётся в
 * запросе как есть: не-inline клавиатура (reply/ForceReply) либо inline, которую rich
 * не умеет. Пустой rest — reply_markup из запроса убирается. */
export function splitMarkup(markup: unknown): { buttons: InputRichBlockButtons[]; rest: Record<string, unknown> } {
  if (markup === undefined || markup === null) return { buttons: [], rest: {} };
  const keep = { reply_markup: markup };
  const kb = markup as { inline_keyboard?: unknown; force_reply?: boolean };
  if (!Array.isArray(kb.inline_keyboard) || kb.force_reply) return { buttons: [], rest: keep };
  const buttons: InputRichBlockButtons[] = [];
  for (const row of kb.inline_keyboard as WireButton[][]) {
    if (!Array.isArray(row)) return { buttons: [], rest: keep };
    const line: RichMessageButton[] = [];
    for (const b of row) {
      const rich = richButton(b);
      if (!rich) return { buttons: [], rest: keep };
      line.push(rich);
    }
    // в блоке 1-8 кнопок: длинный ряд режем
    for (let i = 0; i < line.length; i += 8) buttons.push({ type: "buttons", buttons: line.slice(i, i + 8) });
  }
  return { buttons, rest: {} };
}

/** кнопки — последними блоками, старые кнопки убираются. */
const withButtons = (blocks: InputRichBlock[], buttons: InputRichBlockButtons[]): InputRichBlock[] => [
  ...blocks.filter((b) => b.type !== "buttons"),
  ...buttons,
];

// ───────────────────────── состояние процесса ─────────────────────────

/** Кнопки в inline-выдаче. По документации chosen_inline_result приходит с
 * inline_message_id, только если у сообщения есть inline keyboard; про блок buttons
 * Bot API не обещает, а без id сообщение не заменить треком. Поэтому rich-кнопки в
 * выдаче пробуем, а при первом chosen без id кладём обычную клавиатуру — и запоминаем
 * это в БД (бот-флаг richUi.ts, см. richInlineRollback), чтобы рестарт и деплой не
 * начинали пробовать заново. RICH_INLINE_BUTTONS=0 — не пробовать, =1 — не откатывать. */
let inlineButtonsOff = process.env.RICH_INLINE_BUTTONS === "0";
const inlineButtonsPinned = process.env.RICH_INLINE_BUTTONS !== undefined;
export const inlineRichButtons = (): boolean => !inlineButtonsOff;

/** Бот-флаг (BotFlagsDb): rich-кнопки inline-выдачи не дали inline_message_id. Через
 * RICH_INLINE_OFF_TTL_MS пробуем снова — Bot API может научиться. */
export const RICH_INLINE_OFF_FLAG = "rich_inline_off";
export const RICH_INLINE_OFF_TTL_MS = 7 * 24 * 3600_000;

/** Откат закрепляется вне процесса (BotFlagsDb): вызывается при старте, если флаг не протух. */
export function inlineRichButtonsOff(): void {
  if (!inlineButtonsPinned) inlineButtonsOff = true;
}

let onInlineRollback: (() => Promise<void>) | null = null;

/** Куда сообщить об откате, чтобы он пережил рестарт; сбои записи только логируем. */
export function richInlineRollback(persist: (() => Promise<void>) | null): void {
  onInlineRollback = persist;
}

/** chosen пришёл без inline_message_id: если результат ушёл с rich-кнопками — они его
 * не дают, и плейсхолдер такого результата не заменить. Откатываем inline-кнопки. */
export function richChosenWithoutId(resultId: string): void {
  if (inlineButtonsPinned || inlineButtonsOff || !pendingResults.has(resultId)) return;
  inlineButtonsOff = true;
  log.error(
    `[rich] chosen без inline_message_id (result=${resultId.slice(0, 64)}): rich-кнопки в выдаче его не дают — обычные клавиатуры, пока не истечёт срок (RICH_INLINE_BUTTONS=0 — закрепить)`,
  );
  void onInlineRollback?.().catch((e: unknown) => log.warning(`[rich] откат inline-кнопок не сохранён: ${e}`));
}

const scope = new AsyncLocalStorage<boolean>();

/** rich-оформление по настройке того, кто вызвал API, когда в параметрах вызова его нет:
 * ответ на inline-запрос и правки inline-сообщения (id чата там не будет). */
export function richUiScope<T>(enabled: boolean, fn: () => T): T {
  return scope.run(enabled, fn);
}

/** Содержимое rich-сообщений по целям (без кнопок): editMessageReplyMarkup не принимает
 * rich_message, так что правку только кнопок шлём как editMessageText с тем же текстом. */
let lastRich = new LRUMap<string, InputRichBlock[]>(4000);
/** rich-содержимое результатов выдачи до chosen: ключ — id результата. */
let pendingResults = new LRUMap<string, InputRichBlock[]>(5000);

const targetKey = (p: { chat_id?: string | number; message_id?: number; inline_message_id?: string }): string | null =>
  p.inline_message_id
    ? `i:${p.inline_message_id}`
    : p.chat_id !== undefined && p.message_id !== undefined
      ? `c:${p.chat_id}:${p.message_id}`
      : null;

const contentOf = (rich: InputRichMessage | undefined): InputRichBlock[] | null => {
  const blocks = rich?.blocks?.filter((b) => b.type !== "buttons");
  return blocks && blocks.length ? blocks : null;
};

function remember(key: string | null, rich: InputRichMessage | undefined): void {
  const content = contentOf(rich);
  if (key && content) lastRich.set(key, content);
}

/** chosen: результат выдачи стал сообщением — его rich-содержимое теперь известно и по inline_message_id. */
export function adoptInlineResult(resultId: string, inlineMessageId: string): void {
  const content = pendingResults.get(resultId);
  if (content) lastRich.set(`i:${inlineMessageId}`, content);
}

/** Только для тестов: снять откат inline-кнопок и забыть содержимое сообщений. */
export function resetRichUiState(): void {
  inlineButtonsOff = process.env.RICH_INLINE_BUTTONS === "0";
  onInlineRollback = null;
  lastRich = new LRUMap(4000);
  pendingResults = new LRUMap(5000);
}

// ───────────────────────── запросы ─────────────────────────

function richResult(result: Result, inlineButtons: boolean) {
  const { input_message_content: content, caption, caption_entities, reply_markup, ...rest } = result;
  const blocks = content
    ? content.message_text && !content.parse_mode && uiBlocks(content.message_text, content.entities)
    : mediaBlocks({ ...result, media: result.audio_file_id });
  if (!blocks) return result;
  const rich = { input_message_content: { rich_message: { blocks } } };
  if (!inlineButtons) return { ...rest, reply_markup, ...rich };
  const kb = splitMarkup(reply_markup);
  if (kb.rest.reply_markup) return { ...rest, reply_markup, ...rich };
  // реестр «результат ушёл с rich-кнопками»: последний ответ по id выигрывает (id общие у юзеров)
  if (typeof result.id === "string") {
    if (kb.buttons.length) pendingResults.set(result.id, blocks);
    else pendingResults.delete(result.id);
  }
  return { ...rest, input_message_content: { rich_message: { blocks: withButtons(blocks, kb.buttons) } } };
}

export function richRequest(method: string, input: Params) {
  const { reply_markup, ...rest } = input;
  if (method === "answerInlineQuery" && input.results?.length) {
    const results = input.results.map((r) => richResult(r, inlineRichButtons()));
    return results.some((r, i) => r !== input.results![i]) ? { method, params: { ...rest, results } } : null;
  }
  const { text, entities, link_preview_options, media, audio, photo, caption, caption_entities, ...target } = rest;
  const kb = splitMarkup(reply_markup);
  if (method === "editMessageReplyMarkup") {
    // только rich-сообщение, содержимое которого помним; иначе вызов уходит как есть
    const key = targetKey(target);
    const prev = key && !kb.rest.reply_markup ? lastRich.get(key) : undefined;
    const blocks = prev ? withButtons(prev, kb.buttons) : [];
    return blocks.length ? { method: "editMessageText", params: { ...target, rich_message: { blocks } } } : null;
  }
  if (
    rest.rich_message ||
    rest.parse_mode ||
    (!rest.chat_id && !rest.inline_message_id) ||
    (link_preview_options && !link_preview_options.is_disabled)
  )
    return null;
  const blocks =
    method === "editMessageMedia" && rest.inline_message_id && media
      ? mediaBlocks(media)
      : method === "sendAudio" && Number(rest.chat_id) > 0
        ? mediaBlocks({ type: "audio", media: audio, caption, caption_entities })
        : method === "sendPhoto" && Number(rest.chat_id) > 0
          ? mediaBlocks({ type: "photo", media: photo, caption, caption_entities })
          : (method === "sendMessage" || method === "editMessageText") && text
            ? uiBlocks(text, entities)
            : null;
  return blocks
    ? {
        method: method.startsWith("send") ? "sendRichMessage" : "editMessageText",
        params: { ...target, ...kb.rest, rich_message: { blocks: withButtons(blocks, kb.buttons) } },
      }
    : null;
}

/** Ошибки, с которыми обычный запрос упал бы так же: повторять его смысла нет. */
const SAME_ERROR =
  /not modified|message_id_invalid|chat_id_invalid|message to edit not found|can't be edited|too long|deactivated|blocked|chat not found|not started|rights|message text is empty/i;

/** 400 — Bot API не принял rich-форму, которую собрали мы (не поддерживает блок, не понял
 * кнопку): исходный запрос вернёт то, что уходило до rich. 404 — метода sendRichMessage нет. */
function rejected(code: number, description: string, method: string) {
  return code === 404 ? method === "sendRichMessage" : code === 400 && !SAME_ERROR.test(description);
}

/** rich-оформление в личке — по настройке юзера (id чата лички = id юзера); группы и
 * каналы — всегда. Без предиката (тесты, smoke) — всем. */
export interface RichUiOptions {
  richForChat?: (userId: number) => Promise<boolean>;
}

const METHODS = [
  "sendMessage",
  "editMessageText",
  "answerInlineQuery",
  "editMessageMedia",
  "sendAudio",
  "sendPhoto",
  "editMessageReplyMarkup",
  "sendRichMessage",
] as const;

/** Хук onApiCall видит метод и params до отправки; вернув результат вместо next(),
 * подменяем вызов. Хуки делят один объект params и не могут сменить метод у next(),
 * так что правку кнопок rich-сообщения шлём прямым вызовом editMessageText. */
export function installRichUi(bot: Bot, o: RichUiOptions = {}) {
  let unsupportedUntil = 0;
  const passthrough = new WeakSet<object>();
  const enabled = async (method: string, p: Params): Promise<boolean> => {
    if (typeof p.chat_id === "number" && p.chat_id > 0 && o.richForChat) {
      // сбой чтения настройки не должен ломать отправку
      try {
        return await o.richForChat(p.chat_id);
      } catch {
        return true;
      }
    }
    return scope.getStore() ?? true;
  };
  bot.onApiCall([...METHODS], async ({ method, params }, next) => {
    if (!params || passthrough.has(params)) return next();
    const p = params as Params;
    if (method === "sendRichMessage") {
      // чужой вызов (richMessage.ts): не меняем, только запоминаем содержимое для правки кнопок
      const res = (await next()) as { message_id?: number; chat?: { id?: number } } | undefined;
      remember(targetKey({ chat_id: res?.chat?.id, message_id: res?.message_id }), p.rich_message);
      return res;
    }
    if (p.rich_message || Date.now() < unsupportedUntil) return next();
    // загрузка файла (Buffer/stream) rich не умеет — на проводе всегда file_id
    if (method === "sendAudio" && typeof p.audio !== "string") return next();
    if (method === "sendPhoto" && typeof p.photo !== "string") return next();
    if (method === "editMessageMedia" && typeof p.media?.media !== "string") return next();
    if (!(await enabled(method, p))) return next();
    // на этой границе FormattableString ещё не раскрыт в текст и entities (в методах без
    // форматируемых полей его и не бывает — берём params как есть)
    const formatted = FormattableMap[method]?.({ ...params } as never) ?? p;
    if (!formatted) return next();
    const request = richRequest(method, JSON.parse(JSON.stringify(formatted)) as Params);
    if (!request) return next();
    try {
      if (request.method === "sendRichMessage") {
        const res = await bot.api.sendRichMessage(request.params as never);
        remember(targetKey(request.params), request.params.rich_message);
        return res;
      }
      if (request.method === "editMessageText") {
        const res = await bot.api.editMessageText(request.params as never);
        remember(targetKey(request.params), request.params.rich_message);
        return res;
      }
      // Повторный вызов answerInlineQuery попал бы в тот же хук.
      if (method === "answerInlineQuery" && "results" in request.params) {
        const rich = { ...params, results: request.params.results as typeof params.results };
        passthrough.add(rich);
        return await bot.api.answerInlineQuery(rich);
      }
    } catch (e) {
      // Не повторяем запрос с неопределённым исходом: 429 и 5xx уходят наверх.
      if (!(e instanceof TelegramError) || !rejected(e.code, e.message, request.method)) throw e;
      if (e.code === 404) unsupportedUntil = Date.now() + 300000;
    }
    return next();
  });
}
