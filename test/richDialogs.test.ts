/** Настройки rich (тумблеры в разделе «✨ оформление»): тексты, маппинг on/off, сохранение (без сети/БД). */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { WindowView } from "@yaebal/morda";
import type { Container } from "../src/bot/container.ts";
import {
  buildMenuDialog,
  radioOnClick,
  richCurrent,
  richLabel,
  richSave,
  richToggleOnClick,
  richUiToggleOnClick,
  settingsMainText,
} from "../src/bot/dialogs.ts";
import { lookRootText } from "../src/bot/texts.ts";
import type { ApiBot as Bot } from "../src/bot/types.ts";
import type { UserSettings } from "../src/storage/settings.ts";

const base = {
  track_layout: "button",
  track_send_mode: "stub",
  track_quality: "best",
  card_layout: "button",
  card_progress: "wavy",
  card_aspect: "16:9",
  card_toggles: { album: true, type: false, year: true, label: false, track_no: false, avatar: true },
  rich_messages: false,
} as unknown as UserSettings;

function fakeContainer() {
  const calls: Array<[number, boolean]> = [];
  const uiCalls: Array<[number, boolean]> = [];
  const invalidated: number[] = [];
  const container = {
    settingsDb: {
      setRichMessages: async (u: number, v: boolean) => {
        calls.push([u, v]);
        return v;
      },
      setRichUi: async (u: number, v: boolean) => {
        uiCalls.push([u, v]);
        return v;
      },
    },
    invalidateUserSettings: (u: number) => invalidated.push(u),
  } as unknown as Container;
  return { container, calls, uiCalls, invalidated };
}

test("richLabel / richCurrent: on/off <-> boolean, default off", () => {
  assert.equal(richLabel("on"), "вкл");
  assert.equal(richLabel("off"), "выкл");
  assert.equal(richCurrent({ ...base, rich_messages: true }), "on");
  assert.equal(richCurrent({ ...base, rich_messages: false }), "off");
});

test("richSave: пишет boolean нужному юзеру и возвращает применённое значение", async () => {
  const { container, calls } = fakeContainer();
  assert.equal(await richSave(container, 7, "on"), "on");
  assert.equal(await richSave(container, 8, "off"), "off");
  assert.deepEqual(calls, [
    [7, true],
    [8, false],
  ]);
});

test("radioOnClick: сохраняет, инвалидирует кэш юзера, затем ре-рендер (dialog.invalidate)", async () => {
  const { container, calls, invalidated } = fakeContainer();
  const order: string[] = [];
  const ctx = {
    from: { id: 42 },
    answer: async () => order.push("answer"),
    dialog: { invalidate: () => void order.push("show") },
  };
  await radioOnClick(container, richLabel, (u, v) => richSave(container, u, v))(ctx as never, "on");
  assert.deepEqual(calls, [[42, true]]);
  assert.deepEqual(invalidated, [42]);
  assert.equal(order.at(-1), "show");
});

test("тексты: главная настроек показывает rich-оформление и карточка+трек с учётом общего выключателя", () => {
  const on = settingsMainText({ ...base, rich_messages: true }).text;
  assert.match(on, /rich-оформление: вкл/);
  assert.match(on, /карточка \+ трек: вкл/);
  const off = settingsMainText(base).text;
  assert.match(off, /rich-оформление: вкл/, "rich-оформление по умолчанию включено");
  assert.match(off, /карточка \+ трек: выкл/);
  const uiOff = settingsMainText({ ...base, rich_messages: true, rich_ui: false }).text;
  assert.match(uiOff, /rich-оформление: выкл/);
  assert.match(uiOff, /карточка \+ трек: выкл/, "при выключенном оформлении карточка+трек тоже не работает");
  assert.match(lookRootText({ ...base, rich_messages: true }).text, /rich-оформление: вкл\s+карточка \+ трек: вкл/);
});

/** окно morda: рендер с фейковым ctx (настройки из контейнера). */
async function viewOf(windowId: string, s: UserSettings): Promise<WindowView> {
  const container = { getUserSettings: async () => s } as unknown as Container;
  const def = buildMenuDialog({} as Bot, container);
  const win = def[windowId];
  assert.ok(win, `окно ${windowId} есть`);
  const render = typeof win === "function" ? win : win.render;
  const frame = { window: windowId, params: undefined, data: {}, hooks: [], intent: "i" };
  return render({ from: { id: 1 }, chat: { id: 1 } } as never, frame);
}

/** лейблы кнопок окна. */
async function labelsOf(windowId: string, s: UserSettings): Promise<string[]> {
  const view = await viewOf(windowId, s);
  return (view.keyboard ?? []).flat().map((b) => b.label);
}

test("настройки: три раздела, оба rich-тумблера живут в «✨ оформление», в «карточке» их нет", async () => {
  const top = await labelsOf("settings", base);
  assert.ok(
    ["трек", "карточка", "оформление"].every((l) => top.some((t) => t.includes(l))),
    top.join("|"),
  );
  assert.ok(!top.some((t) => t.includes("карточка + трек")), "в корне настроек пункта карточка+трек нет");
  const def = buildMenuDialog({} as Bot, {} as Container);
  assert.ok(def.s_track && def.s_card && def.s_look);
  assert.equal(def.s_rich, undefined);
  const track = await labelsOf("s_track", base);
  assert.ok(["качество", "подпись и кнопки", "способ отправки"].every((l) => track.some((t) => t.includes(l))));
  const card = await labelsOf("s_card", base);
  assert.ok(
    ["поля", "прогресс", "соотношение", "подпись и кнопки"].every((l) => card.some((t) => t.includes(l))),
    card.join("|"),
  );
  assert.ok(!card.some((t) => t.includes("карточка + трек")), "из «карточки» тумблер переехал в «оформление»");
  const look = await labelsOf("s_look", base);
  assert.ok(
    look.some((t) => t.includes("rich-оформление: вкл")),
    look.join("|"),
  );
  assert.ok(
    look.some((t) => t.includes("карточка + трек: выкл")),
    look.join("|"),
  );
  assert.ok(look.at(-1)!.includes("назад"));
  const lookOn = await labelsOf("s_look", { ...base, rich_messages: true });
  assert.ok(lookOn.some((t) => t.includes("карточка + трек: вкл")));
  // при выключенном rich-оформлении остаётся только общий тумблер (иначе нечем вернуть обратно)
  const lookOff = await labelsOf("s_look", { ...base, rich_messages: true, rich_ui: false });
  assert.ok(
    lookOff.some((t) => t.includes("rich-оформление: выкл")),
    lookOff.join("|"),
  );
  assert.ok(!lookOff.some((t) => t.includes("карточка + трек")), lookOff.join("|"));
});

test("радио-окно: варианты по два в ряд, текущее « ✓» подсвечено, последняя — «назад»", async () => {
  const container = { getUserSettings: async () => base } as unknown as Container;
  const view = await viewOf("s_quality", base);
  const kb = view.keyboard ?? [];
  assert.deepEqual(
    kb.map((r) => r.length),
    [2, 1, 1],
  );
  const labels = kb.flat().map((b) => b.label);
  const marked = labels.filter((l) => l.endsWith(" ✓"));
  assert.equal(marked.length, 1, labels.join("|"));
  assert.ok(labels.at(-1)!.includes("назад"));
  assert.ok(kb.flat().filter((b) => "style" in b && b.style === "success").length >= 1, "текущий пункт подсвечен");
});

test("тумблер rich-оформление: переключает значение, сбрасывает кэш, ре-рендер", async () => {
  for (const [start, expected] of [
    [true, false],
    [false, true],
  ] as const) {
    const { container, uiCalls, invalidated } = fakeContainer();
    (container as unknown as { getUserSettings: unknown }).getUserSettings = async () => ({
      ...base,
      rich_ui: start,
    });
    let shown = 0;
    const ctx = { from: { id: 9 }, answer: async () => {}, dialog: { invalidate: () => void shown++ } };
    await richUiToggleOnClick(container)(ctx as never);
    assert.deepEqual(uiCalls, [[9, expected]]);
    assert.deepEqual(invalidated, [9]);
    assert.equal(shown, 1);
  }
});

test("тумблер карточка+трек: переключает значение, сбрасывает кэш, ре-рендер", async () => {
  for (const [start, expected] of [
    [false, true],
    [true, false],
  ] as const) {
    const { container, calls, invalidated } = fakeContainer();
    (container as unknown as { getUserSettings: unknown }).getUserSettings = async () => ({
      ...base,
      rich_messages: start,
    });
    let shown = 0;
    const ctx = { from: { id: 9 }, answer: async () => {}, dialog: { invalidate: () => void shown++ } };
    await richToggleOnClick(container)(ctx as never);
    assert.deepEqual(calls, [[9, expected]]);
    assert.deepEqual(invalidated, [9]);
    assert.equal(shown, 1);
  }
});
