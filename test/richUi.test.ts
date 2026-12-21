import assert from "node:assert/strict";
import { test } from "node:test";
import { Bot, bold } from "gramio";
import { installRichUi, richRequest, uiBlocks } from "../src/bot/richUi.ts";
import { helpText, trackRootText } from "../src/bot/texts.ts";
import type { UserSettings } from "../src/storage/settings.ts";

test("настройки и справка: таблица, раскрываемые списки и код", () => {
  const t = trackRootText({ track_layout: "button", track_quality: "best", track_send_mode: "stub" } as UserSettings);
  const table = uiBlocks(t.text, t.entities)?.[1];
  assert.ok(table?.type === "table");
  assert.equal(table.cells.length, 3);
  const h = helpText("nowymbot");
  const blocks = uiBlocks(h.text, h.entities)!;
  assert.equal(blocks.filter((b) => b.type === "details").length, 2);
  assert.match(JSON.stringify(blocks), /"list"/);
  assert.match(JSON.stringify(blocks), /"code"/);
});

test("GramIO: преобразует форматирование, сохраняет кнопки и откатывается после отказа API", async (t) => {
  const bot = new Bot("1:test");
  installRichUi(bot);
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ method: url.split("/").at(-1)!, body });
    if (body.results?.[0]?.input_message_content?.rich_message)
      return Response.json({ ok: false, error_code: 400, description: "can't parse rich message" }, { status: 400 });
    return Response.json({ ok: true, result: true });
  });
  await bot.api.sendMessage({ chat_id: 1, text: bold("старт") });
  await bot.api.editMessageMedia({
    inline_message_id: "abc",
    media: { type: "audio", media: "FID", caption: bold("трек") },
  });
  await bot.api.answerInlineQuery({
    inline_query_id: "q",
    results: [
      {
        type: "audio",
        id: "42",
        audio_file_id: "FID",
        reply_markup: { inline_keyboard: [[{ text: "♥", callback_data: "like:t:42" }]] },
      },
    ],
  });
  assert.deepEqual(
    calls.map((c) => c.method),
    ["sendRichMessage", "editMessageText", "answerInlineQuery", "answerInlineQuery"],
  );
  assert.match(JSON.stringify(calls[0]), /bold/);
  assert.match(JSON.stringify(calls[1]), /FID/);
  assert.match(JSON.stringify(calls[2]), /like:t:42/);
  assert.ok(!JSON.stringify(calls[3]).includes("rich_message"));
});

test("inline: готовый трек, ссылка на альбом и замена плейсхолдера", () => {
  const input = {
    results: [
      {
        type: "audio",
        audio_file_id: "FILE",
        caption: "🎶 песня",
        caption_entities: [{ type: "bold" as const, offset: 3, length: 5 }],
      },
      { type: "article", input_message_content: { message_text: "альбом" } },
    ],
  };
  const data = richRequest("answerInlineQuery", input);
  assert.deepEqual(
    JSON.parse(JSON.stringify(data)).params.results.map(
      (r: { input_message_content: { rich_message: { blocks: unknown[] } } }) =>
        r.input_message_content.rich_message.blocks,
    ),
    [
      [
        { type: "audio", audio: { type: "audio", media: "FILE" } },
        { type: "paragraph", text: ["🎶 ", { type: "bold", text: "песня" }] },
      ],
      [{ type: "paragraph", text: ["альбом"] }],
    ],
  );
  assert.equal(input.results[0]?.caption, "🎶 песня");
  assert.equal(
    richRequest("editMessageMedia", { inline_message_id: "xyz", media: { type: "photo", media: "PHOTO" } })?.method,
    "editMessageText",
  );
  assert.equal(richRequest("sendPhoto", { chat_id: 1, photo: "PHOTO", reply_markup: { inline_keyboard: [] } } as never)?.method, "sendRichMessage");
  assert.equal(richRequest("sendAudio", { chat_id: -100, audio: "FILE" }), null);
});
test("итог выгрузки: счётчик, время и свёрнутый список пропусков", () => {
  const blocks = uiBlocks(
    "альбом\n▓▓▓▓░░░░░░░░░░░░ 1/4, за 20 с\n\n❌ не вышло отправить:\n- первый\n- второй\n- третий",
  )!;
  assert.equal(blocks.at(-1)?.type, "details");
  assert.ok(blocks.some((b) => b.type === "table" && String(b.cells[0]?.[1]?.text) === "1/4"));
});
