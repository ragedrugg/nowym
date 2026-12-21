import assert from "node:assert/strict";
import { test } from "node:test";
import type { Container } from "../src/bot/container.ts";
import { richScopeFor } from "../src/bot/handlers/inline/index.ts";
import { resetRichUiState, richRequest, richUiFetch, richUiScope, splitMarkup, uiBlocks } from "../src/bot/richUi.ts";
import { helpText, trackRootText } from "../src/bot/texts.ts";
import type { UserSettings } from "../src/storage/settings.ts";

/** транспорт с журналом: отвечает ok (message_id и chat — из запроса), либо заданной ошибкой. */
function fakeApi(handlers: Record<string, (p: Record<string, unknown>) => Response> = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = async (input: string | Request | URL, init?: RequestInit): Promise<Response> => {
    const method = String(input).split("/").pop() ?? "";
    const params = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, params });
    const hit = handlers[method];
    if (hit) return hit(params);
    return Response.json({ ok: true, result: { message_id: 7, chat: { id: params.chat_id ?? 1 } } });
  };
  return { call, calls, at: (i: number) => calls[i] as { method: string; params: Record<string, unknown> } };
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
  const call = richUiFetch(async (url, init) => {
    assert.equal(url, "https://example.org/editMessageText");
    const p = JSON.parse(String(init?.body));
    assert.equal(p.message_id, 7);
    assert.ok(!("reply_markup" in p));
    assert.deepEqual(p.rich_message.blocks.at(-1), {
      type: "buttons",
      buttons: [{ text: "стоп", callback_data: "cancel" }],
    });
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

test("inline: контент результата-альбома — audio и текст в rich_message", () => {
  const input = {
    results: [
      {
        id: "album:1",
        type: "audio",
        audio_file_id: "FILE",
        caption: "🎶 песня",
        caption_entities: [{ type: "bold" as const, offset: 3, length: 5 }],
      },
      { id: "playlist:1", type: "article", input_message_content: { message_text: "альбом" } },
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
  assert.ok(blocks.some((b) => b.type === "table" && b.cells[0]?.[1]?.text === "1/4"));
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
  // лайк: текст «♥» — запасной глиф той же иконки, с иконкой остаётся одно сердце
  assert.deepEqual(
    splitMarkup({
      inline_keyboard: [[{ text: "♥", callback_data: "like:t:42", icon_custom_emoji_id: "HEART" }]],
    }).buttons[0]?.buttons[0],
    { text: [{ type: "custom_emoji", custom_emoji_id: "HEART", alternative_text: "•" }], callback_data: "like:t:42" },
  );
  // не-inline и неизвестные rich клавиатуры остаются в запросе как есть
  assert.deepEqual(splitMarkup({ keyboard: [[{ text: "a" }]] }).rest.reply_markup, { keyboard: [[{ text: "a" }]] });
  assert.deepEqual(splitMarkup({ force_reply: true }).rest, { reply_markup: { force_reply: true } });
  assert.deepEqual(splitMarkup({ inline_keyboard: [[{ text: "pay", pay: {} }]] }).buttons, []);
  assert.deepEqual(splitMarkup(undefined), { buttons: [], rest: {} });
});

test("на проводе: sendMessage/sendPhoto/sendAudio → sendRichMessage без reply_markup, ряд = блок buttons", async () => {
  const api = fakeApi();
  const call = richUiFetch(api.call);
  await call("https://example.org/sendMessage", {
    body: JSON.stringify({ chat_id: 1, text: "меню", reply_markup: menuKb }),
  });
  assert.equal(api.at(0).method, "sendRichMessage");
  assert.ok(!("reply_markup" in api.at(0).params));
  assert.deepEqual(
    (api.at(0).params.rich_message as { blocks: { type: string }[] }).blocks.map((b) => b.type),
    ["paragraph", "buttons", "buttons"],
  );
  await call("https://example.org/sendPhoto", {
    body: JSON.stringify({
      chat_id: 1,
      photo: "PHOTO",
      reply_markup: { inline_keyboard: [[{ text: "a", url: "u" }]] },
    }),
  });
  assert.equal(api.at(1).method, "sendRichMessage");
  assert.deepEqual(
    (api.at(1).params.rich_message as { blocks: { type: string }[] }).blocks.map((b) => b.type),
    ["photo", "buttons"],
  );
});

test("editMessageReplyMarkup: rich-сообщение → editMessageText с прежним текстом и новыми кнопками", async () => {
  resetRichUiState();
  const api = fakeApi();
  const call = richUiFetch(api.call);
  await call("https://example.org/sendRichMessage", {
    body: JSON.stringify({ chat_id: 10, rich_message: { blocks: [{ type: "paragraph", text: "качаю" }] } }),
  });
  await call("https://example.org/editMessageReplyMarkup", {
    body: JSON.stringify({
      chat_id: 10,
      message_id: 7,
      reply_markup: { inline_keyboard: [[{ text: "стоп", callback_data: "x" }]] },
    }),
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
  await call("https://example.org/editMessageReplyMarkup", {
    body: JSON.stringify({
      chat_id: 10,
      message_id: 7,
      reply_markup: { inline_keyboard: [[{ text: "снова", callback_data: "y" }]] },
    }),
  });
  assert.equal((api.at(2).params.rich_message as { blocks: unknown[] }).blocks.length, 2);
  // неизвестная цель (после рестарта) — запрос уходит как есть
  await call("https://example.org/editMessageReplyMarkup", {
    body: JSON.stringify({ chat_id: 10, message_id: 999, reply_markup: { inline_keyboard: [] } }),
  });
  assert.equal(api.at(3).method, "editMessageReplyMarkup");
});

test("inline: rich-кнопки — только результатам, которые бот не правит; плейсхолдер трека и карточка — как были", () => {
  const kb = { inline_keyboard: [[{ text: "качаю…", callback_data: "load:1" }]] };
  // плейсхолдер трека, карточка, rich-карточка: бот заменяет их по inline_message_id, а Bot API
  // отдаёт его только сообщению с inline-клавиатурой — уходят байт в байт как были
  for (const id of ["tm:123", "123", "npc:1:2", "lyc:1:2:3", "npr:1:2"]) {
    const result = { id, type: "article", input_message_content: { message_text: "⏳" }, reply_markup: kb };
    assert.equal(richRequest("answerInlineQuery", { results: [result] }), null, `${id}: запрос не меняется`);
  }
  // альбом/плейлист после chosen не правятся — кнопка уходит блоком
  const album = {
    id: "album:123",
    type: "article",
    input_message_content: { message_text: "сборник" },
    reply_markup: { inline_keyboard: [[{ text: "в лс", url: "https://t.me/nowym_bot?start=album" }]] },
  };
  const out = richRequest("answerInlineQuery", { results: [album] }) as {
    params: {
      results: (Record<string, unknown> & { input_message_content: { rich_message: { blocks: unknown[] } } })[];
    };
  };
  assert.equal(out.params.results[0]?.reply_markup, undefined);
  assert.deepEqual(out.params.results[0]?.input_message_content.rich_message.blocks, [
    { type: "paragraph", text: ["сборник"] },
    { type: "buttons", buttons: [{ text: "в лс", url: "https://t.me/nowym_bot?start=album" }] },
  ]);
  // без id результат тоже не трогаем
  assert.equal(
    richRequest("answerInlineQuery", {
      results: [{ type: "article", input_message_content: { message_text: "x" }, reply_markup: kb }],
    }),
    null,
  );
});

test("выключатель rich: настройка юзера выключена → всё уходит как есть; группы — всегда rich", async () => {
  const api = fakeApi();
  const call = richUiFetch(api.call, { richForChat: async (id) => id !== 5 });
  await call("https://example.org/sendMessage", {
    body: JSON.stringify({ chat_id: 5, text: "меню", reply_markup: menuKb }),
  });
  assert.equal(api.at(0).method, "sendMessage");
  assert.deepEqual(api.at(0).params.reply_markup, menuKb);
  await call("https://example.org/sendMessage", {
    body: JSON.stringify({ chat_id: 6, text: "меню", reply_markup: menuKb }),
  });
  assert.equal(api.at(1).method, "sendRichMessage");
  await call("https://example.org/sendMessage", {
    body: JSON.stringify({ chat_id: -100, text: "меню", reply_markup: menuKb }),
  });
  assert.equal(api.at(2).method, "sendRichMessage");
});

test("выключатель rich: inline-запрос и правки inline-сообщения — по скоупу того, кто спросил", async () => {
  const api = fakeApi();
  const call = richUiFetch(api.call);
  const body = JSON.stringify({
    results: [{ id: "album:1", type: "article", input_message_content: { message_text: "x" } }],
  });
  await richUiScope(false, () => call("https://example.org/answerInlineQuery", { body }));
  assert.deepEqual(api.at(0).params, JSON.parse(body));
  await richUiScope(true, () => call("https://example.org/answerInlineQuery", { body }));
  assert.ok(JSON.stringify(api.at(1).params).includes('"rich_message"'));
  await richUiScope(false, () =>
    call("https://example.org/editMessageText", { body: JSON.stringify({ inline_message_id: "IM", text: "статус" }) }),
  );
  assert.ok(!("rich_message" in api.at(2).params));
});

test("API отказал rich с кнопками → запрос уходит обычным текстом с клавиатурой", async () => {
  const api = fakeApi({
    sendRichMessage: () =>
      Response.json({ ok: false, error_code: 400, description: "Bad Request: CUSTOM_EMOJI_INVALID" }, { status: 400 }),
  });
  const call = richUiFetch(api.call);
  await call("https://example.org/sendMessage", {
    body: JSON.stringify({ chat_id: 1, text: "меню", reply_markup: menuKb }),
  });
  assert.deepEqual(
    api.calls.map((c) => c.method),
    ["sendRichMessage", "sendMessage"],
  );
  assert.deepEqual(api.at(1).params.reply_markup, menuKb);
  // «not modified» и прочие ошибки самого сообщения повторять не надо
  const same = fakeApi({
    editMessageText: () =>
      Response.json(
        { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
        { status: 400 },
      ),
  });
  const edit = richUiFetch(same.call);
  const res = await edit("https://example.org/editMessageText", {
    body: JSON.stringify({ chat_id: 1, message_id: 7, text: "тот же", reply_markup: menuKb }),
  });
  assert.equal(res.status, 400);
  assert.equal(same.calls.length, 1);
});

test("inline-роутер: rich по настройке спросившего; сбой чтения настройки выдачу не роняет", async () => {
  const body = JSON.stringify({
    results: [{ id: "album:1", type: "article", input_message_content: { message_text: "x" } }],
  });
  for (const [settings, rich] of [
    [{ rich_ui: false }, false],
    [{}, true],
    [new Error("pg down"), true],
  ] as const) {
    const api = fakeApi();
    const container = {
      getUserSettings: async () => {
        if (settings instanceof Error) throw settings;
        return settings;
      },
    } as unknown as Pick<Container, "getUserSettings">;
    await richScopeFor(container, 1, () => richUiFetch(api.call)("https://example.org/answerInlineQuery", { body }));
    assert.equal(api.at(0).method === "answerInlineQuery", true);
    assert.equal(JSON.stringify(api.at(0).params).includes('"rich_message"'), rich);
  }
});
