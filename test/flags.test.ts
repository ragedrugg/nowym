/** bot_flags: key/value всего бота (fake pool, без БД) — хранение отката rich inline-кнопок. */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { RICH_INLINE_OFF_FLAG, RICH_INLINE_OFF_TTL_MS } from "../src/bot/richUi.ts";
import { BotFlagsDb } from "../src/storage/flags.ts";
import { usersPool } from "../src/storage/pool.ts";

type Call = { sql: string; params: unknown[] | undefined };

function fakeQuery(t: { mock: { method: (...a: never[]) => unknown } }, rows: Record<string, unknown>[]): Call[] {
  const calls: Call[] = [];
  (t.mock.method as (o: object, m: string, f: unknown) => unknown)(
    usersPool,
    "query",
    async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows, rowCount: rows.length };
    },
  );
  return calls;
}

test("initSchema: CREATE TABLE IF NOT EXISTS bot_flags, без деструктивного DDL", async (t) => {
  const calls = fakeQuery(t as never, []);
  await new BotFlagsDb().initSchema();
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /CREATE TABLE IF NOT EXISTS bot_flags/);
  assert.match(calls[0]?.sql ?? "", /key\s+TEXT\s+PRIMARY KEY/);
  assert.doesNotMatch(calls[0]?.sql ?? "", /\b(DROP|TRUNCATE|DELETE)\b/i);
});

test("get: нет строки → null; есть → значение; параметризован по ключу", async (t) => {
  const none = fakeQuery(t as never, []);
  assert.equal(await new BotFlagsDb().get("k"), null);
  assert.deepEqual(none[0]?.params, ["k"]);
  fakeQuery(t as never, [{ value: "1", updated_at: new Date() }]);
  assert.equal(await new BotFlagsDb().get("k"), "1");
});

test("get: флаг старше maxAgeMs — протух и не учитывается", async (t) => {
  const fresh = new Date(Date.now() - 1000).toISOString();
  fakeQuery(t as never, [{ value: "1", updated_at: fresh }]);
  assert.equal(await new BotFlagsDb().get(RICH_INLINE_OFF_FLAG, RICH_INLINE_OFF_TTL_MS), "1");
  const stale = new Date(Date.now() - RICH_INLINE_OFF_TTL_MS - 1000).toISOString();
  fakeQuery(t as never, [{ value: "1", updated_at: stale }]);
  assert.equal(await new BotFlagsDb().get(RICH_INLINE_OFF_FLAG, RICH_INLINE_OFF_TTL_MS), null);
  // без maxAge протухания нет
  fakeQuery(t as never, [{ value: "1", updated_at: stale }]);
  assert.equal(await new BotFlagsDb().get(RICH_INLINE_OFF_FLAG), "1");
});

test("set: параметризованный UPSERT (обновляет value и updated_at), не задевает чужие ключи", async (t) => {
  const calls = fakeQuery(t as never, []);
  await new BotFlagsDb().set("rich_inline_off", "1");
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.sql ?? "", /INSERT INTO bot_flags \(key, value, updated_at\)/);
  assert.match(
    calls[0]?.sql ?? "",
    /ON CONFLICT \(key\) DO UPDATE SET\s+value\s+= EXCLUDED\.value,\s+updated_at = NOW\(\)/,
  );
  assert.deepEqual(calls[0]?.params, ["rich_inline_off", "1"]);
});

test("remove: DELETE только по ключу", async (t) => {
  const calls = fakeQuery(t as never, []);
  await new BotFlagsDb().remove("rich_inline_off");
  assert.equal(calls[0]?.sql, "DELETE FROM bot_flags WHERE key = $1");
  assert.deepEqual(calls[0]?.params, ["rich_inline_off"]);
});
