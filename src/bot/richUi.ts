import type { InputRichBlock, MessageEntity, RichText } from "@yaebal/types";

// На границе yaebal уже раскрыл FormatResult в текст и UTF-16 offsets.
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
  const settings = /^(⚙️ настройки|🎧 трек|🖼 карточка)\n/.test(text);
  const help = text.startsWith("🎵 что я умею\n");
  const health = text.startsWith("📊 статус\n");
  const table = (rows: RichText[][]): InputRichBlock => ({
    type: "table",
    is_compact: true,
    is_striped: true,
    cells: rows.map((row) => row.map((text, i) => ({ text, align: i ? "right" : "left", valign: "middle" }))),
  });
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
  audio_file_id?: string;
  input_message_content?: { message_text?: string; entities?: MessageEntity[]; parse_mode?: string };
}
interface Params extends Omit<MediaFields, "media"> {
  results?: Result[];
  media?: MediaFields;
  chat_id?: string | number;
  inline_message_id?: string;
  audio?: string;
  photo?: string;
  text?: string;
  entities?: MessageEntity[];
  rich_message?: unknown;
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

function richResult(result: Result) {
  const { input_message_content: content, caption, caption_entities, ...rest } = result;
  const blocks = content
    ? content.message_text && !content.parse_mode && uiBlocks(content.message_text, content.entities)
    : mediaBlocks({ ...result, media: result.audio_file_id });
  return blocks ? { ...rest, input_message_content: { rich_message: { blocks } } } : result;
}

export function richRequest(method: string, input: Params) {
  if (method === "answerInlineQuery" && input.results?.length) {
    const results = input.results.map(richResult);
    return results.some((r, i) => r !== input.results![i]) ? { method, params: { ...input, results } } : null;
  }
  const { text, entities, link_preview_options, media, audio, photo, caption, caption_entities, ...rest } = input;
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
        params: { ...rest, rich_message: { blocks } },
      }
    : null;
}

function rejected(code: number, description: string, method: string) {
  return (
    (code === 404 && method === "sendRichMessage") ||
    (code === 400 &&
      /rich.?message|rich.?text|rich.?block|message text is empty|can't parse (?:input|blocks)|method not found|input_message_content_invalid|message_content_invalid/i.test(
        description,
      ))
  );
}

export function richUiFetch(transport: typeof fetch): typeof fetch {
  let unsupportedUntil = 0;
  return async (input, init) => {
    if (
      typeof input !== "string" ||
      !/\/(?:sendMessage|editMessageText|answerInlineQuery|editMessageMedia|sendAudio|sendPhoto)$/.test(input) ||
      typeof init?.body !== "string" ||
      Date.now() < unsupportedUntil
    )
      return transport(input, init);
    const prefix = input.lastIndexOf("/") + 1;
    const request = richRequest(input.slice(prefix), JSON.parse(init.body));
    if (!request) return transport(input, init);
    const res = await transport(input.slice(0, prefix) + request.method, {
      ...init,
      body: JSON.stringify(request.params),
    });
    // Не повторяем запрос с неопределённым исходом. 429 и 5xx обрабатывает исходный слой.
    if (res.status !== 400 && res.status !== 404) return res;
    const error = (await res
      .clone()
      .json()
      .catch(() => null)) as { ok: boolean; error_code: number; description: string } | null;
    if (error?.ok !== false || error.error_code !== res.status) return res;
    if (!rejected(res.status, error.description, request.method)) return res;
    if (res.status === 404) unsupportedUntil = Date.now() + 300000;
    await res.body?.cancel();
    return transport(input, init);
  };
}
