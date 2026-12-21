import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { sendFile } from "../src/bot/telegramSender.ts";
import { HttpClient } from "../src/infra/http.ts";
import { type CacheMetadata, CacheService } from "../src/services/cache.ts";
import type { CacheDb } from "../src/storage/cache.ts";
import { TaggingService } from "../src/tagging/service.ts";

test("файл на диске: повтор multipart при 429, очистка при успехе и ошибке", async (t) => {
  const bodies: Buffer[] = [];
  const audio = Buffer.from("ID3-test-payload");
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.end(audio);
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    bodies.push(Buffer.concat(chunks));
    if (bodies.length === 1) {
      res.writeHead(429);
      res.end(JSON.stringify({ ok: false, parameters: { retry_after: 0 } }));
      return;
    }
    if (bodies.length === 3) {
      res.writeHead(400);
      res.end('{"ok":false}');
      return;
    }
    res.end(JSON.stringify({ ok: true, result: { message_id: 4, document: { file_id: "cached" } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}`;
  const paths: string[] = [];
  let saves = 0;
  const svc = new CacheService(
    {
      sendAudioToChannel: async (data, opts) => {
        assert.ok(!Buffer.isBuffer(data));
        paths.push(data.path);
        return sendFile(url, "1", data.path, opts);
      },
      deleteChannelMessage: async () => {},
    },
    {
      get: async () => null,
      save: async () => {
        saves++;
      },
    } as unknown as CacheDb,
    new HttpClient(),
    new TaggingService(),
  );
  const meta = { artist: "a", title: "t", duration: 900, cover_data: Buffer.from("cover-data") } as CacheMetadata;
  for (const result of ["cached", null]) {
    assert.equal(await svc.downloadAndCacheTrack("1", async () => url, meta), result);
    assert.ok(paths.every((path) => !existsSync(path)));
  }
  assert.equal(saves, 1);
  assert.equal(paths.length, 2);
  assert.equal(bodies.length, 3);
  for (const body of bodies) {
    assert.ok(body.includes(audio));
    assert.ok(body.includes("cover-data"));
  }
});
