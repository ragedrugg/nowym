/** Флаги всего бота (не юзера) — key/value в users-БД. Сюда попадает то, что должно
 * пережить рестарт и деплой: например «rich-кнопки в inline-выдаче не дают
 * inline_message_id» (richUi.ts). */
import { usersPool } from "./pool.ts";

export class BotFlagsDb {
  async initSchema(): Promise<void> {
    await usersPool.query(`
      CREATE TABLE IF NOT EXISTS bot_flags (
        key         TEXT         PRIMARY KEY,
        value        TEXT         NOT NULL,
        updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      )
    `);
  }

  /** Значение флага; с maxAgeMs — только если он не старше (протухший флаг = нет флага). */
  async get(key: string, maxAgeMs?: number): Promise<string | null> {
    const res = await usersPool.query<{ value: string; updated_at: string | Date }>(
      "SELECT value, updated_at FROM bot_flags WHERE key = $1",
      [key],
    );
    const row = res.rows[0];
    if (!row) return null;
    if (maxAgeMs !== undefined && Date.now() - new Date(row.updated_at).getTime() > maxAgeMs) return null;
    return row.value;
  }

  async set(key: string, value: string): Promise<void> {
    await usersPool.query(
      `
      INSERT INTO bot_flags (key, value, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET
          value      = EXCLUDED.value,
          updated_at = NOW()
      `,
      [key, value],
    );
  }

  async remove(key: string): Promise<void> {
    await usersPool.query("DELETE FROM bot_flags WHERE key = $1", [key]);
  }
}
