import assert from "node:assert/strict";
import { test } from "node:test";
import { richRequest, richUiFetch, uiBlocks } from "../src/bot/richUi.ts";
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

test("редактирование прогресса сохраняет id, кнопку отмены, ссылку и UTF-16", async () => {
  const reply_markup = { inline_keyboard: [[{ text: "стоп", callback_data: "cancel" }]] };
  const call = richUiFetch(async (url, init) => {
    assert.equal(url, "https://example.org/editMessageText");
    const p = JSON.parse(String(init?.body));
    assert.equal(p.message_id, 7);
    assert.deepEqual(p.reply_markup, reply_markup);
    assert.deepEqual(p.rich_message.blocks[0].text, ["🎧 ", { type: "url", text: "[x]", url: "https://example.org" }]);
    assert.ok(!("text" in p));
    return Response.json({ ok: true });
  });
  await call("https://example.org/editMessageText", {
    body: JSON.stringify({
      chat_id: 1,
      message_id: 7,
      reply_markup,
      text: "🎧 [x]",
      entities: [{ type: "text_link", offset: 3, length: 3, url: "https://example.org" }],
    }),
  });
});

test("старый API: один отказ и обычный текст; 429, 5xx и сетевой сбой не дублируют отправку", async () => {
  const url = "https://example.org/sendMessage";
  const init = { body: JSON.stringify({ chat_id: 2, text: "ищу" }) };
  const calls: string[] = [];
  const call = richUiFetch(async (input) => {
    calls.push(String(input));
    return input === url ? Response.json({ ok: true }) : Response.json({ ok: false, error_code: 404 }, { status: 404 });
  });
  await call(url, init);
  await call(url, init);
  assert.deepEqual(calls, ["https://example.org/sendRichMessage", url, url]);
  for (const status of [429, 502, 0]) {
    let count = 0;
    const attempt = richUiFetch(async () => {
      count++;
      if (!status) throw Error("offline");
      return new Response(null, { status });
    });
    if (status) assert.equal((await attempt(url, init)).status, status);
    else await assert.rejects(attempt(url, init), /offline/);
    assert.equal(count, 1);
  }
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
  assert.ok(blocks.some((b) => b.type === "table" && b.cells[0]?.[1]?.text === "1/4"));
});
