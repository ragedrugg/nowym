import type { InputRichBlock, MessageEntity, RichText } from "@yaebal/types";

// На границе yaebal уже раскрыл FormatResult в текст и UTF-16 offsets.
export function uiBlocks(text: string, entities: MessageEntity[] = []): InputRichBlock[] | null {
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
  for (const section of text.matchAll(/[^\n]+(?:\n[^\n]+)*/g)) {
    const lines = Array.from(section[0].matchAll(/[^\n]+/g), (m) => ({
      value: m[0],
      start: section.index + m.index,
      end: section.index + m.index + m[0].length,
    }));
    const first = lines[0]!;
    const title =
      help ||
      (settings && !first.value.includes(": ")) ||
      (!blocks.length &&
        (first.value === "👋 привет" || entities.some((e) => e.type === "bold" && e.offset < first.end)));
    const body: InputRichBlock[] = [];
    if (title) lines.shift();
    if (settings && lines.length && lines.every((l) => l.value.includes(": "))) {
      body.push({
        type: "table",
        is_compact: true,
        is_striped: true,
        cells: lines.map((l) => {
          const idx = l.start + l.value.indexOf(": ");
          return [
            { text: l.value.slice(0, idx - l.start), align: "left", valign: "middle" },
            { text: inline(idx + 2, l.end), align: "right", valign: "middle" },
          ];
        }),
      });
    } else {
      for (const l of lines) {
        const paragraph = { type: "paragraph", text: inline(l.start, l.end) } as const;
        if (
          help &&
          entities.some((e) => e.type === "blockquote" && e.offset <= l.start && e.offset + e.length > l.start)
        ) {
          const last = body.at(-1);
          if (last?.type === "list") last.items.push({ blocks: [paragraph] });
          else body.push({ type: "list", items: [{ blocks: [paragraph] }] });
        } else body.push(paragraph);
      }
    }
    if (help && blocks.length) {
      blocks.push({ type: "details", summary: first.value, blocks: body });
      continue;
    }
    if (title) blocks.push({ type: "heading", size: blocks.length ? 4 : 2, text: inline(first.start, first.end) });
    blocks.push(...body);
  }
  return blocks.length ? blocks : null;
}

// Только JSON личных чатов. Inline, готовые rich-сообщения, media и copyMessage идут напрямую.
export function richUiFetch(transport: typeof fetch): typeof fetch {
  let unsupportedUntil = 0;
  return async (input, init) => {
    if (
      typeof input !== "string" ||
      !/(?:\/sendMessage|\/editMessageText)$/.test(input) ||
      typeof init?.body !== "string" ||
      Date.now() < unsupportedUntil
    )
      return transport(input, init);
    const { text, entities, link_preview_options, ...rest } = JSON.parse(init.body);
    if (
      typeof text !== "string" ||
      !text ||
      !(rest.chat_id > 0) ||
      rest.parse_mode ||
      rest.rich_message ||
      rest.inline_message_id ||
      (link_preview_options && !link_preview_options.is_disabled)
    )
      return transport(input, init);
    const blocks = uiBlocks(text, entities);
    if (!blocks) return transport(input, init);
    const url = input.replace(/\/sendMessage$/, "/sendRichMessage");
    const res = await transport(url, { ...init, body: JSON.stringify({ ...rest, rich_message: { blocks } }) });
    // Не повторяем запрос с неопределённым исходом. 429 и 5xx обрабатывает исходный слой.
    if (res.status !== 400 && res.status !== 404) return res;
    const error = (await res
      .clone()
      .json()
      .catch(() => null)) as { ok: boolean; error_code: number; description: string } | null;
    if (error?.ok !== false || error.error_code !== res.status) return res;
    if (res.status === 404 && url !== input) unsupportedUntil = Date.now() + 300000;
    else if (
      res.status !== 400 ||
      !/rich.?message|rich.?text|rich.?block|message text is empty|can't parse (?:input|blocks)|method not found/i.test(
        error.description,
      )
    )
      return res;
    await res.body?.cancel();
    return transport(input, init);
  };
}
