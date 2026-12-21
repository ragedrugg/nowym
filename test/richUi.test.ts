import assert from "node:assert/strict";
import { test } from "node:test";
import { Bot, bold, TelegramError } from "gramio";
import type { Container } from "../src/bot/container.ts";
import { richScopeFor } from "../src/bot/handlers/inline/index.ts";
import {
  adoptInlineResult,
  inlineRichButtons,
  inlineRichButtonsOff,
  installRichUi,
  type RichUiOptions,
  resetRichUiState,
  richChosenWithoutId,
  richInlineRollback,
  richRequest,
  richUiScope,
  splitMarkup,
  uiBlocks,
} from "../src/bot/richUi.ts";
import { helpText, trackRootText } from "../src/bot/texts.ts";
import type { UserSettings } from "../src/storage/settings.ts";

type Call = { method: string; params: Record<string, unknown> };

/** бот с журналом: хук installRichUi видит { method, params }, next() отвечает ok (message_id
 * и chat — из запроса), либо ошибкой из handlers (как Bot API бросил бы TelegramError). */
function fakeBot(o: RichUiOptions = {}, handlers: Record<string, (p: Record<string, unknown>) => Response> = {}) {
  const calls: Call[] = [];
  const respond = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    const hit = handlers[method];
    if (hit) {
      const data = (await hit(params).json()) as { ok: boolean };
      if (!data.ok) throw new TelegramError(data as never, method as never, params as never);
    }
    // как Bot API: результат — data.result, ошибка — TelegramError
    return { message_id: 7, chat: { id: params.chat_id ?? 1 } };
  };
  const api = new Proxy(
    {},
    { get: (_, method) => (params: Record<string, unknown>) => respond(String(method), params) },
  );
  type Hook = (
    ctx: { method: string; params: Record<string, unknown> },
    next: () => Promise<unknown>,
  ) => Promise<unknown>;
  let hook!: Hook;
  const bot = {
    api,
    onApiCall: (_methods: unknown, h: Hook) => {
      hook = h;
    },
  } as unknown as Bot;
  installRichUi(bot, o);
  const call = (method: string, params: Record<string, unknown>) =>
    hook({ method, params }, () => respond(method, params));
  return { call, calls, at: (i: number) => calls[i] as Call };
}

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

test("редактирование прогресса сохраняет id, ссылку и UTF-16, а кнопки уходят блоком", async () => {
  const reply_markup = { inline_keyboard: [[{ text: "стоп", callback_data: "cancel" }]] };
  const { call, at } = fakeBot();
  await call("editMessageText", {
    chat_id: 1,
    message_id: 7,
    text: "🎧 [x]",
    entities: [{ type: "text_link", offset: 3, length: 3, url: "https://example.org" }],
    reply_markup,
  });
  assert.equal(at(0).method, "editMessageText");
  const p = at(0).params;
  assert.equal(p.message_id, 7);
  assert.ok(!("reply_markup" in p));
  assert.deepEqual((p.rich_message as { blocks: unknown[] }).blocks.at(-1), {
    type: "buttons",
    buttons: [{ text: "стоп", callback_data: "cancel" }],
  });
  assert.deepEqual((p.rich_message as { blocks: { text?: unknown }[] }).blocks[0]?.text, [
    "🎧 ",
    { type: "url", text: "[x]", url: "https://example.org" },
  ]);
  assert.ok(!("text" in p));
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

test("старый API: один отказ и обычный текст; 429, 5xx и сетевой сбой не дублируют отправку", async () => {
  const params = { chat_id: 2, text: "ищу" };
  const old = fakeBot({}, { sendRichMessage: () => Response.json({ ok: false, error_code: 404 }, { status: 404 }) });
  await old.call("sendMessage", params);
  await old.call("sendMessage", params);
  assert.deepEqual(
    old.calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage", "sendMessage"],
  );
  for (const status of [429, 502, 0]) {
    const api = fakeBot(
      {},
      {
        sendRichMessage: () => {
          if (!status) throw Error("offline");
          return Response.json({ ok: false, error_code: status, description: "flood" }, { status });
        },
      },
    );
    await assert.rejects(api.call("sendMessage", params), status ? TelegramError : /offline/);
    assert.equal(api.calls.length, 1);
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
  assert.equal(
    richRequest("sendPhoto", { chat_id: 1, photo: "PHOTO", reply_markup: { inline_keyboard: [] } } as never)?.method,
    "sendRichMessage",
  );
  assert.equal(richRequest("sendAudio", { chat_id: -100, audio: "FILE" }), null);
});
test("итог выгрузки: счётчик, время и свёрнутый список пропусков", () => {
  const blocks = uiBlocks(
    "альбом\n▓▓▓▓░░░░░░░░░░░░ 1/4, за 20 с\n\n❌ не вышло отправить:\n- первый\n- второй\n- третий",
  )!;
  assert.equal(blocks.at(-1)?.type, "details");
  assert.ok(blocks.some((b) => b.type === "table" && String(b.cells[0]?.[1]?.text) === "1/4"));
});

// ───────────────────────── кнопки ─────────────────────────

const menuKb = {
  inline_keyboard: [
    [
      { text: "трек", callback_data: "dlg:track", icon_custom_emoji_id: "ICON1", style: "primary" },
      { text: "карточка", callback_data: "dlg:card", style: "danger" },
    ],
    [{ text: "▶️ ▷ открыть", url: "https://music.yandex.ru/track/1", style: "link" }],
  ],
};

test("кнопки: inline-клавиатура → блок buttons, иконки → custom_emoji, style у url отбрасывается", () => {
  const { buttons, rest } = splitMarkup(menuKb);
  assert.deepEqual(rest, {});
  assert.deepEqual(buttons, [
    {
      type: "buttons",
      buttons: [
        {
          text: [{ type: "custom_emoji", custom_emoji_id: "ICON1", alternative_text: "•" }, " трек"],
          style: "primary",
          callback_data: "dlg:track",
        },
        { text: "карточка", style: "danger", callback_data: "dlg:card" },
      ],
    },
    { type: "buttons", buttons: [{ text: "▶️ ▷ открыть", url: "https://music.yandex.ru/track/1" }] },
  ]);
  // не-inline и неизвестные rich клавиатуры остаются в запросе как есть
  assert.deepEqual(splitMarkup({ keyboard: [[{ text: "a" }]] }).rest.reply_markup, { keyboard: [[{ text: "a" }]] });
  assert.deepEqual(splitMarkup({ force_reply: true }).rest, { reply_markup: { force_reply: true } });
  assert.deepEqual(splitMarkup({ inline_keyboard: [[{ text: "pay", pay: {} }]] }).buttons, []);
  assert.deepEqual(splitMarkup(undefined), { buttons: [], rest: {} });
});

test("на проводе: sendMessage/sendPhoto/sendAudio → sendRichMessage без reply_markup, ряд = блок buttons", async () => {
  const api = fakeBot();
  await api.call("sendMessage", { chat_id: 1, text: "меню", reply_markup: menuKb });
  assert.equal(api.at(0).method, "sendRichMessage");
  assert.ok(!("reply_markup" in api.at(0).params));
  assert.deepEqual(
    (api.at(0).params.rich_message as { blocks: { type: string }[] }).blocks.map((b) => b.type),
    ["paragraph", "buttons", "buttons"],
  );
  await api.call("sendPhoto", {
    chat_id: 1,
    photo: "PHOTO",
    reply_markup: { inline_keyboard: [[{ text: "a", url: "u" }]] },
  });
  assert.equal(api.at(1).method, "sendRichMessage");
  assert.deepEqual(
    (api.at(1).params.rich_message as { blocks: { type: string }[] }).blocks.map((b) => b.type),
    ["photo", "buttons"],
  );
});

test("editMessageReplyMarkup: rich-сообщение → editMessageText с прежним текстом и новыми кнопками", async () => {
  resetRichUiState();
  const api = fakeBot();
  await api.call("sendRichMessage", { chat_id: 10, rich_message: { blocks: [{ type: "paragraph", text: "качаю" }] } });
  await api.call("editMessageReplyMarkup", {
    chat_id: 10,
    message_id: 7,
    reply_markup: { inline_keyboard: [[{ text: "стоп", callback_data: "x" }]] },
  });
  assert.equal(api.at(1).method, "editMessageText");
  assert.deepEqual(api.at(1).params.rich_message, {
    blocks: [
      { type: "paragraph", text: "качаю" },
      { type: "buttons", buttons: [{ text: "стоп", callback_data: "x" }] },
    ],
  });
  assert.ok(!("reply_markup" in api.at(1).params));
  // повторная правка: кнопки заменяются, а не добавляются
  await api.call("editMessageReplyMarkup", {
    chat_id: 10,
    message_id: 7,
    reply_markup: { inline_keyboard: [[{ text: "снова", callback_data: "y" }]] },
  });
  assert.equal((api.at(2).params.rich_message as { blocks: unknown[] }).blocks.length, 2);
  // неизвестная цель (после рестарта) — запрос уходит как есть
  await api.call("editMessageReplyMarkup", { chat_id: 10, message_id: 999, reply_markup: { inline_keyboard: [] } });
  assert.equal(api.at(3).method, "editMessageReplyMarkup");
});

test("inline: кнопки выдачи — блоком; выбранный результат связывается с inline_message_id для правки кнопок", () => {
  resetRichUiState();
  const kb = { inline_keyboard: [[{ text: "качаю…", callback_data: "load:1" }]] };
  const out = richRequest("answerInlineQuery", {
    results: [{ id: "tm:1", type: "article", input_message_content: { message_text: "⏳" }, reply_markup: kb }],
  }) as {
    params: { results: { reply_markup?: unknown; input_message_content: { rich_message: { blocks: unknown[] } } }[] };
  };
  assert.equal(out.params.results[0]?.reply_markup, undefined);
  assert.deepEqual(out.params.results[0]?.input_message_content.rich_message.blocks.at(-1), {
    type: "buttons",
    buttons: [{ text: "качаю…", callback_data: "load:1" }],
  });
  const edit = () =>
    richRequest("editMessageReplyMarkup", {
      inline_message_id: "IM",
      reply_markup: { inline_keyboard: [[{ text: "снова", callback_data: "load:2" }]] },
    });
  // до chosen содержимое сообщения неизвестно
  assert.equal(edit(), null);
  adoptInlineResult("tm:1", "IM");
  assert.deepEqual((edit() as { params: { rich_message: { blocks: unknown[] } } }).params.rich_message.blocks, [
    { type: "paragraph", text: ["⏳"] },
    { type: "buttons", buttons: [{ text: "снова", callback_data: "load:2" }] },
  ]);
});

test("inline: chosen без inline_message_id для результата с rich-кнопками → обычная клавиатура + откат сохранён", async () => {
  resetRichUiState();
  const api = fakeBot();
  const kb = { inline_keyboard: [[{ text: "качаю…", callback_data: "load:1" }]] };
  const results = [{ id: "tm:1", type: "article", input_message_content: { message_text: "⏳" }, reply_markup: kb }];
  let persisted = 0;
  richInlineRollback(async () => void persisted++);
  await api.call("answerInlineQuery", { results });
  assert.ok(!("reply_markup" in (api.at(0).params.results as Record<string, unknown>[])[0]!));
  // rich-кнопки inline_message_id не дают — откат: rich-контент остаётся, клавиатура обычная
  richChosenWithoutId("tm:1");
  await new Promise((r) => setImmediate(r));
  assert.equal(persisted, 1);
  await api.call("answerInlineQuery", { results });
  assert.deepEqual((api.at(1).params.results as { reply_markup?: unknown }[])[0]?.reply_markup, kb);
  // повторный chosen без id уже ничего не пишет
  resetRichUiState();
  richInlineRollback(async () => void persisted++);
  richChosenWithoutId("tm:404");
  assert.equal(persisted, 1, "неизвестный результат (уходил без rich-кнопок) отката не вызывает");
  assert.ok(JSON.stringify(richRequest("answerInlineQuery", { results })).includes('"buttons"'));
  // рестарт: контейнер прочитал бот-флаг → inline-кнопки выключены, rich в чатах работает
  resetRichUiState();
  inlineRichButtonsOff();
  assert.equal(inlineRichButtons(), false);
  const off = richRequest("answerInlineQuery", { results }) as { params: { results: { reply_markup?: unknown }[] } };
  assert.deepEqual(off.params.results[0]?.reply_markup, kb, "обычная клавиатура на месте");
  assert.ok(!JSON.stringify(off).includes('"type":"buttons"'), "rich-кнопок нет");
  assert.equal(
    richRequest("sendMessage", { chat_id: 1, text: "меню", reply_markup: menuKb })?.method,
    "sendRichMessage",
  );
  // сбой сохранения отката не мешает остальному (только лог)
  resetRichUiState();
  richInlineRollback(async () => {
    throw new Error("pg down");
  });
  const prev = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = "SILENT";
  try {
    // результат снова ушёл с rich-кнопками — иначе chosen без id ничего не значит
    assert.ok(richRequest("answerInlineQuery", { results }));
    richChosenWithoutId("tm:1");
    await new Promise((r) => setImmediate(r));
    assert.equal(inlineRichButtons(), false);
  } finally {
    if (prev === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = prev;
    richInlineRollback(null);
  }
});

test("выключатель rich: настройка юзера выключена → всё уходит как есть; группы — всегда rich", async () => {
  const api = fakeBot({ richForChat: async (id) => id !== 5 });
  await api.call("sendMessage", { chat_id: 5, text: "меню", reply_markup: menuKb });
  assert.equal(api.at(0).method, "sendMessage");
  assert.deepEqual(api.at(0).params.reply_markup, menuKb);
  await api.call("sendMessage", { chat_id: 6, text: "меню", reply_markup: menuKb });
  assert.equal(api.at(1).method, "sendRichMessage");
  await api.call("sendMessage", { chat_id: -100, text: "меню", reply_markup: menuKb });
  assert.equal(api.at(2).method, "sendRichMessage");
});

test("выключатель rich: сбой чтения настройки отправку не ломает — оформляем", async () => {
  const api = fakeBot({
    richForChat: async () => {
      throw new Error("pg down");
    },
  });
  await api.call("sendMessage", { chat_id: 5, text: "меню", reply_markup: menuKb });
  assert.equal(api.at(0).method, "sendRichMessage");
});

test("выключатель rich: inline-запрос и правки inline-сообщения — по скоупу того, кто спросил", async () => {
  const api = fakeBot();
  const params = { results: [{ type: "article", input_message_content: { message_text: "x" } }] };
  await richUiScope(false, () => api.call("answerInlineQuery", params));
  assert.deepEqual(api.at(0).params, params);
  await richUiScope(true, () => api.call("answerInlineQuery", params));
  assert.ok(JSON.stringify(api.at(1).params).includes('"rich_message"'));
  await richUiScope(false, () => api.call("editMessageText", { inline_message_id: "IM", text: "статус" }));
  assert.ok(!("rich_message" in api.at(2).params));
});

test("API отказал rich с кнопками → запрос уходит обычным текстом с клавиатурой", async () => {
  const api = fakeBot(
    {},
    {
      sendRichMessage: () =>
        Response.json(
          { ok: false, error_code: 400, description: "Bad Request: CUSTOM_EMOJI_INVALID" },
          { status: 400 },
        ),
    },
  );
  await api.call("sendMessage", { chat_id: 1, text: "меню", reply_markup: menuKb });
  assert.deepEqual(
    api.calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage"],
  );
  assert.deepEqual(api.at(1).params.reply_markup, menuKb);
  // «not modified» и прочие ошибки самого сообщения повторять не надо
  const same = fakeBot(
    {},
    {
      editMessageText: () =>
        Response.json(
          { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
          { status: 400 },
        ),
    },
  );
  await assert.rejects(
    same.call("editMessageText", { chat_id: 1, message_id: 7, text: "тот же", reply_markup: menuKb }),
    (e: unknown) => e instanceof TelegramError && e.code === 400,
  );
  assert.equal(same.calls.length, 1);
});

test("загрузка файла (не file_id) rich не умеет — уходит как есть", async () => {
  const api = fakeBot();
  const file = new Blob(["x"]);
  await api.call("sendPhoto", {
    chat_id: 1,
    photo: file,
    reply_markup: { inline_keyboard: [[{ text: "a", url: "u" }]] },
  });
  assert.equal(api.at(0).method, "sendPhoto");
  assert.ok(api.at(0).params.photo === file, "тело файла не сериализуется");
});

test("inline-роутер: rich по настройке спросившего; сбой чтения настройки выдачу не роняет", async () => {
  const params = { results: [{ type: "article", input_message_content: { message_text: "x" } }] };
  for (const [settings, rich] of [
    [{ rich_ui: false }, false],
    [{}, true],
    [new Error("pg down"), true],
  ] as const) {
    const api = fakeBot();
    const container = {
      getUserSettings: async () => {
        if (settings instanceof Error) throw settings;
        return settings;
      },
    } as unknown as Pick<Container, "getUserSettings">;
    await richScopeFor(container, 1, () => api.call("answerInlineQuery", params));
    assert.equal(api.at(0).method === "answerInlineQuery", true);
    assert.equal(JSON.stringify(api.at(0).params).includes('"rich_message"'), rich);
  }
});
