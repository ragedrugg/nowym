import assert from "node:assert/strict";
import { test } from "node:test";
import { richUiFetch, uiBlocks } from "../src/bot/richUi.ts";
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
