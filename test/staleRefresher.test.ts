/** StaleRefresher: выбор токена среди кандидатов, quality сквозь refresh. Без БД/сети. */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { StaleRefresher } from "../src/services/stale.ts";

const track = {
  id: 1,
  title: "t",
  artists: [],
  albums: [],
  durationMs: 1000,
};

function build(opts: {
  candidates: number[];
  tokens: Record<number, string | null | "throw">;
  stale: { track_id: string; quality: string }[];
  limit?: number;
}) {
  const staleQueries: [number, number][] = [];
  const touched: [string, string | undefined][] = [];
  const downloads: { id: string; quality: unknown; codec: unknown }[] = [];
  const clientUsers: number[] = [];
  const resolved: number[] = [];
  const bestQualities: unknown[] = [];
  const losslessCalls: unknown[][] = [];
  // biome-ignore lint/suspicious/noExplicitAny: фейк клиента, тесты подменяют методы
  const yandex: Record<string, (...args: any[]) => Promise<any>> = {
    getTrackById: async () => track,
    getBestDownloadInfo: async (_t: unknown, q: unknown) => {
      bestQualities.push(q);
      return { codec: "mp3", bitrateInKbps: 192 };
    },
    directLinkFromInfo: async () => "http://x",
    getLosslessDownload: async (...a: unknown[]) => {
      losslessCalls.push(a);
      return null;
    },
    getAlbum: async () => null,
  };
  const deps = {
    cacheDb: {
      getStaleUncached: async (hours: number, limit: number) => {
        staleQueries.push([hours, limit]);
        return opts.stale;
      },
      touchStale: async (id: string, q?: string) => {
        touched.push([id, q]);
      },
    },
    usersDb: {
      candidateUserIds: async () => opts.candidates,
    },
    cacheService: {
      downloadAndCacheTrack: async (id: string, _u: unknown, _m: unknown, c: unknown, q: unknown) => {
        downloads.push({ id, quality: q, codec: c });
        return "fid";
      },
    },
    resolveToken: async (uid: number) => {
      resolved.push(uid);
      const t = opts.tokens[uid];
      if (t === "throw") throw new Error("decrypt failed");
      return t ?? null;
    },
    getYandexClient: async (_t: string, uid: number) => {
      clientUsers.push(uid);
      return yandex;
    },
  };
  return {
    // biome-ignore lint/suspicious/noExplicitAny: частичные фейки зависимостей
    r: new StaleRefresher(deps as any, opts.limit),
    touched,
    downloads,
    clientUsers,
    resolved,
    staleQueries,
    bestQualities,
    losslessCalls,
    yandex,
  };
}

test("мёртвый первый юзер → берётся следующий кандидат", async () => {
  const h = build({
    candidates: [10, 20, 30],
    tokens: { 10: null, 20: "tok", 30: "tok" },
    stale: [{ track_id: "1", quality: "lossy" }],
  });
  await h.r.refreshOnce();
  assert.deepEqual(h.resolved, [10, 20]);
  assert.deepEqual(h.clientUsers, [20]);
  assert.equal(h.downloads.length, 1);
});

test("токен, бросающий при расшифровке, пропускается", async () => {
  const h = build({
    candidates: [10, 20],
    tokens: { 10: "throw", 20: "tok" },
    stale: [{ track_id: "1", quality: "lossy" }],
  });
  await h.r.refreshOnce();
  assert.deepEqual(h.clientUsers, [20]);
});

test("все кандидаты мертвы → прогон пропущен чисто, без скачиваний", async () => {
  const h = build({
    candidates: [10, 20, 30],
    tokens: { 10: null, 20: "throw", 30: null },
    stale: [{ track_id: "1", quality: "lossy" }],
  });
  await h.r.refreshOnce();
  assert.deepEqual(h.resolved, [10, 20, 30]);
  assert.equal(h.clientUsers.length, 0);
  assert.equal(h.downloads.length, 0);
  assert.equal(h.touched.length, 0);
});

test("lossy-пустышка: вариант best, файл в тир lossy", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "1", quality: "lossy" }] });
  await h.r.refreshOnce();
  assert.deepEqual(h.bestQualities, ["best"]);
  assert.deepEqual(h.downloads, [{ id: "1", quality: "lossy", codec: "mp3" }]);
  assert.equal(h.losslessCalls.length, 0);
  assert.equal(h.touched.length, 0);
});

test("economy-пустышка: запрашивается economy, файл в тир economy", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "5", quality: "economy" }] });
  await h.r.refreshOnce();
  assert.deepEqual(h.bestQualities, ["economy"]);
  assert.deepEqual(h.downloads, [{ id: "5", quality: "economy", codec: "mp3" }]);
  assert.equal(h.touched.length, 0);
});

test("lossless-пустышка: get-file-info + flac в тир lossless, best не спрашивается", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "5", quality: "lossless" }] });
  let llCalls = 0;
  h.yandex.getLosslessDownload = async () => {
    llCalls++;
    return { codec: "flac", bitrate: 900, links: () => ["http://flac"] };
  };
  await h.r.refreshOnce();
  assert.equal(llCalls, 1);
  assert.deepEqual(h.bestQualities, []);
  assert.deepEqual(h.downloads, [{ id: "5", quality: "lossless", codec: "flac" }]);
  assert.equal(h.touched.length, 0);
});

test("lossless без источника (нет Plus): отложен, в тир не льётся mp3", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "5", quality: "lossless" }] });
  await h.r.refreshOnce();
  assert.equal(h.losslessCalls.length, 1);
  assert.deepEqual(h.bestQualities, []);
  assert.equal(h.downloads.length, 0);
  assert.deepEqual(h.touched, [["5", "lossless"]]);
});

test("тир эффекта (nightcore): не пересобирается — только touchStale, без запросов к Яндексу", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "5", quality: "nightcore" }] });
  let asked = 0;
  h.yandex.getTrackById = async () => {
    asked++;
    return track;
  };
  await h.r.refreshOnce();
  assert.equal(asked, 0);
  assert.equal(h.downloads.length, 0);
  assert.deepEqual(h.touched, [["5", "nightcore"]]);
});

test("touchStale получает quality строки при неудаче", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "5", quality: "lossy" }] });
  // трек не найден → touchStale
  // biome-ignore lint/suspicious/noExplicitAny: подмена
  (h.r as any).deps.getYandexClient = async () => ({ getTrackById: async () => null });
  await h.r.refreshOnce();
  assert.deepEqual(h.touched, [["5", "lossy"]]);
});

test("R7: STALE_REFRESH_LIMIT уходит в выборку протухших (дефолт 50)", async () => {
  const def = build({ candidates: [1], tokens: { 1: "tok" }, stale: [] });
  await def.r.refreshOnce();
  assert.deepEqual(def.staleQueries, [[24, 50]]);
  const lim = build({ candidates: [1], tokens: { 1: "tok" }, stale: [], limit: 7 });
  await lim.r.refreshOnce();
  assert.deepEqual(lim.staleQueries, [[24, 7]]);
});

test("R7: STALE_REFRESH_LIMIT=0 — ни выборки, ни перекачек, start() не заводит цикл", async () => {
  const h = build({ candidates: [1], tokens: { 1: "tok" }, stale: [{ track_id: "1", quality: "lossy" }], limit: 0 });
  await h.r.refreshOnce();
  h.r.start(1);
  await new Promise((r) => setTimeout(r, 20));
  await h.r.stop();
  assert.deepEqual(h.staleQueries, []);
  assert.equal(h.downloads.length, 0);
  assert.deepEqual(h.resolved, []);
});
