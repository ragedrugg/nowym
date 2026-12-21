// Run from the repository root with node --expose-gc scripts/bench-album.mjs.
// Sample retained ArrayBuffers at download, channel upload and group delivery.
// No network, real credentials or database needed. Not a process RSS benchmark.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const load = (path) => import(pathToFileURL(resolve(path)));
await load("test/setup.ts");
const { AlbumService } = await load("src/services/albums.ts");
const { CacheService } = await load("src/services/cache.ts");
const db = {
  get: async () => null,
  save: async () => {},
  insertInflightAlbum: async () => 1,
  deleteInflight: async () => {},
  markInflightTrackDone: async () => {},
};
let sent = 0,
  uploaded = 0,
  peak = 0;
global.gc();
const baseline = process.memoryUsage().arrayBuffers;
const measure = () => {
  global.gc();
  peak = Math.max(peak, process.memoryUsage().arrayBuffers - baseline);
};
const cache = new CacheService(
  {
    sendAudioToChannel: async (b) => {
      await new Promise((r) => setImmediate(r));
      measure();
      return { fileId: "F" + ++uploaded, messageId: uploaded };
    },
  },
  db,
  {
    downloadAudio: async () => {
      await new Promise((r) => setImmediate(r));
      const b = Buffer.alloc(12 * 1024 ** 2, 1);
      b.write("ID3");
      measure();
      return b;
    },
  },
  { addMetadata: async (b) => b },
);
const service = new AlbumService(
  db,
  cache,
  { enqueue: (f) => f() },
  {},
  {
    api: {
      sendMediaGroup: async (p) => {
        sent += p.media.length;
        measure();
        return p.media.map(() => ({}));
      },
    },
  },
  async () => ({ track_quality: "best" }),
);
await service.sendAlbum({
  chatId: 1,
  userId: 1,
  albumData: {
    id: 7,
    album_type: "",
    year: "",
    genre: "",
    label: "",
    title: "test",
    artist: "a",
    cover_url: "",
    volumes: [],
    tracks: Array.from({ length: 10 }, (_, i) => ({
      id: String(i + 1),
      title: "test",
      durationMs: 300000,
    })),
  },
  progressMsg: { messageId: 99, edit: async () => {} },
  yandex: {
    getBestDownloadInfo: async () => ({ codec: "mp3", bitrateInKbps: 320 }),
    directLinkFromInfo: async () => "url",
  },
});
console.log({ sent, uploaded, peakMiB: peak / 1024 ** 2 });
assert.equal(sent, 10);
assert.equal(uploaded, 10);
assert.ok(peak < 36 * 1024 ** 2, "more than two retained tracks");
