import assert from "node:assert/strict";
import { test } from "node:test";
import { START_PLAYLIST_RE } from "../src/bot/handlers/common.ts";
import { buildPlaylistAlbumData, YandexClient } from "../src/yandex/client.ts";
import type { YaTrack } from "../src/yandex/types.ts";

test("deep-link playlist_<owner>_<kind>: owner с '_' не съедает kind", () => {
  // owner жадный, kind якорится хвостовым _\d+$ — разбор однозначен
  assert.deepEqual(START_PLAYLIST_RE.exec("playlist_some_user_42")?.slice(1), ["some_user", "42"]);
  assert.deepEqual(START_PLAYLIST_RE.exec("playlist_vasya_1035")?.slice(1), ["vasya", "1035"]);
  // owner, сам кончающийся на _<цифры>
  assert.deepEqual(START_PLAYLIST_RE.exec("playlist_user_12_34")?.slice(1), ["user_12", "34"]);
  assert.equal(START_PLAYLIST_RE.exec("playlist_vasya"), null);
  assert.equal(START_PLAYLIST_RE.exec("album_123"), null);
});

function mkTrack(id: number, available = true): YaTrack {
  return { id, title: `трек ${id}`, available };
}

test("buildPlaylistAlbumData — фильтрует недоступные, нумерует оставшиеся по порядку", () => {
  const tracks = [mkTrack(1), mkTrack(2, false), mkTrack(3)];
  const album = buildPlaylistAlbumData(42, "мой плейлист", "avatars.yandex.net/get-music/%%/orig", tracks);

  assert.ok(album);
  assert.equal(album!.tracks.length, 2);
  assert.deepEqual(
    album!.tracks.map((t) => t.id),
    [1, 3],
  );
  assert.equal(album!.tracks[0]!._trackNumber, 1);
  assert.equal(album!.tracks[1]!._trackNumber, 2);
  assert.equal(album!.tracks[0]!._discNumber, 1);
});

test("buildPlaylistAlbumData — все треки недоступны → null", () => {
  const album = buildPlaylistAlbumData(1, "пусто", "", [mkTrack(1, false), mkTrack(2, false)]);
  assert.equal(album, null);
});

test("buildPlaylistAlbumData — пустой список треков → null", () => {
  assert.equal(buildPlaylistAlbumData(1, "пусто", "", []), null);
});

test("buildPlaylistAlbumData — поля AlbumData под переиспользуемую инфру альбомов", () => {
  const album = buildPlaylistAlbumData(42, "мой плейлист", "", [mkTrack(1)]);
  assert.ok(album);
  assert.equal(album!.id, 42);
  assert.equal(album!.title, "мой плейлист");
  assert.equal(album!.artist, "Плейлист");
  assert.equal(album!.album_type, "playlist");
  assert.equal(album!.volumes.length, 1, "один общий 'диск' — у плейлиста нет дисков");
  assert.deepEqual(album!.volumes[0], album!.tracks);
});

test("buildPlaylistAlbumData — пустой coverUri не роняет normalizeCoverUrl", () => {
  const album = buildPlaylistAlbumData(1, "x", "", [mkTrack(1)]);
  assert.equal(album!.cover_url, "");
});

test("D3: YandexClient.getPlaylist кладёт owner в AlbumData (нужен resume)", async () => {
  const client = new YandexClient("token");
  (client as unknown as { lib: unknown }).lib = {
    usersPlaylists: async () => ({ title: "p", tracks: [{ id: 1, track: { id: 1, title: "t", available: true } }] }),
  };
  const data = await client.getPlaylist("alice", 42);
  assert.equal(data?.id, 42);
  assert.equal(data?.playlist_owner, "alice");
});

test("getPlaylist strict: сбой резолва треков — YandexUnavailableError, а не «плейлист не найден»", async () => {
  const client = new YandexClient("token");
  (client as unknown as { lib: unknown }).lib = {
    usersPlaylists: async () => ({ title: "p", tracks: [{ id: 1 }] }), // короткие треки — нужен резолв
    tracks: async () => {
      throw new Error("превышено число попыток: ECONNRESET");
    },
  };
  await assert.rejects(() => client.getPlaylist("alice", 42, { strict: true }), { name: "YandexUnavailableError" });
  // без strict — прежний контракт: лог-фолбэк в пустой список → null
  assert.equal(await client.getPlaylist("alice", 42), null);
});
