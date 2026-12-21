import assert from "node:assert/strict";
import { test } from "node:test";
import { Bot } from "yaebal";
import { registerWidgetHandlers } from "../src/bot/handlers/widgets.ts";
import type { ApiBot } from "../src/bot/types.ts";
import {
  answerWidgetQuery,
  buildLyricsWidgetHtml,
  editMessageWidgetData,
  editSharedWidgetData,
  sendSharedWidget,
  sendWidget,
} from "../src/bot/widgets.ts";

test("lyrics widget embeds escaped LRC and uses TelegramWidget requests", () => {
  const html = buildLyricsWidgetHtml("<title>", "A & B", [{ timeMs: 1200, text: "<line>" }]);
  assert.match(html, /&lt;title&gt;/);
  assert.match(html, /A &amp; B/);
  assert.match(html, /TelegramWidget\.request\('line:'\+n\)/);
  assert.doesNotMatch(html, /Telegram\.WebApp/);
});

test("widget API helpers delegate Bot API 10.5 methods with typed params", async () => {
  const calls: Array<[string, unknown]> = [];
  const api = new Proxy(
    {},
    {
      get: (_target, method: string) => (params: unknown) => {
        calls.push([method, params]);
        return Promise.resolve(method === "answerWidgetQuery" || method.startsWith("edit"));
      },
    },
  );
  const bot = { api } as unknown as ApiBot;

  await sendWidget(bot, { chat_id: 1, html: "<b>nowym</b>" });
  await sendSharedWidget(bot, { chat_id: 1, widget_id: "widget" });
  await answerWidgetQuery(bot, { widget_query_id: "q", data: "ok" });
  await editMessageWidgetData(bot, { chat_id: 1, message_id: 2, chat_data: "state" });
  await editSharedWidgetData(bot, { widget_id: "widget", public_data: "state" });

  assert.deepEqual(
    calls.map(([method]) => method),
    ["sendWidget", "sendSharedWidget", "answerWidgetQuery", "editMessageWidgetData", "editSharedWidgetData"],
  );
});

test("widget_query and shared_widget_query are routed and acknowledged", async () => {
  const methods: string[] = [];
  const bot = new Bot("123:abc", {
    fetch: async (input, init) => {
      methods.push(String(input).split("/").at(-1)!);
      assert.equal(init?.method, "POST");
      return new Response(JSON.stringify({ ok: true, result: true }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  registerWidgetHandlers(bot as never);

  const from = { id: 7, is_bot: false, first_name: "u" };
  const type = { type: "data" as const };
  await bot.handleUpdate({
    update_id: 1,
    widget_query: { id: "q1", from, type, data: "ping", widget_id: "w", chat_instance: "c" },
  });
  await bot.handleUpdate({
    update_id: 2,
    shared_widget_query: { id: "q2", from, type, data: "ping", widget_id: "w" },
  });

  assert.deepEqual(methods, ["answerWidgetQuery", "answerWidgetQuery"]);
});
