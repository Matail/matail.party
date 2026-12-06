// playercode.ts 확인: 코드 모양, 사람이 적은 코드 정리, 마이그레이션 전체를 올린 SQLite 에서 만들기·찾기.
//   node worker/streams/playercode.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CODE_CHARS } from "./room.ts";
import { codeFor, formatPlayerCode, newPlayerCode, normPlayerCode, PLAYER_CODE_LEN, playerFor } from "./playercode.ts";

// 새 코드: 8자, 방 코드 글자만
for (let i = 0; i < 200; i++) {
  const c = newPlayerCode();
  assert.equal(c.length, PLAYER_CODE_LEN);
  assert.ok([...c].every((ch) => CODE_CHARS.includes(ch)), c);
}

// 사람이 적은 코드: 소문자 · 대시 · 공백은 받고, 길이나 글자가 틀리면 null
assert.equal(normPlayerCode("abcd-efgh"), "ABCDEFGH");
assert.equal(normPlayerCode(" K7Q2 M9XD "), "K7Q2M9XD");
assert.equal(normPlayerCode("ABCDEFG"), null);        // 7자
assert.equal(normPlayerCode("ABCDEFGHJ"), null);      // 9자
assert.equal(normPlayerCode("ABCD-EFG0"), null);      // 0 은 쓰지 않는 글자
assert.equal(normPlayerCode(12345678), null);
assert.equal(formatPlayerCode("ABCDEFGH"), "ABCD-EFGH");
assert.equal(normPlayerCode(formatPlayerCode("K7Q2M9XD")), "K7Q2M9XD");

// D1 흉내: node:sqlite 에 migrations/ 전부를 올리고 D1 의 prepare/bind/first/run 만 맞춘다 (rating.test.ts 와 같다)
const sqlite = new DatabaseSync(":memory:");
const dir = new URL("../../migrations/", import.meta.url);
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(f, dir), "utf8"));
const db = {
  prepare(sql: string) {
    const stmt = sqlite.prepare(sql);
    const bound = (args: any[]) => ({
      bind: (...a: any[]) => bound(a),
      first: async () => stmt.get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
    });
    return bound([]);
  },
} as unknown as D1Database;

const now = "2026-12-06T00:00:00.000Z";

// 같은 id 는 늘 같은 코드, 다른 id 는 다른 코드
const a = await codeFor(db, "player-a", now);
assert.equal(await codeFor(db, "player-a", now), a);
const b = await codeFor(db, "player-b", now);
assert.notEqual(a, b);
assert.equal(normPlayerCode(a), a);

// 코드 → id, 없는 코드는 null
assert.equal(await playerFor(db, a), "player-a");
assert.equal(await playerFor(db, b), "player-b");
assert.equal(await playerFor(db, "ZZZZZZZZ"), null);

// 이미 있는 코드와 겹치면 다른 코드로 다시 만든다
sqlite.prepare("INSERT INTO streams_player_codes (code, player_id, created_at) VALUES ('AAAAAAAA', 'taken', ?)").run(now);
const realRandom = crypto.getRandomValues.bind(crypto);
let calls = 0;
crypto.getRandomValues = (<T extends ArrayBufferView | null>(arr: T): T => {
  if (calls++ === 0 && arr instanceof Uint32Array) return (arr.fill(0), arr); // 처음 한 번은 AAAAAAAA
  return realRandom(arr as any) as T;
}) as typeof crypto.getRandomValues;
const c = await codeFor(db, "player-c", now);
crypto.getRandomValues = realRandom;
assert.notEqual(c, "AAAAAAAA");
assert.equal(await playerFor(db, "AAAAAAAA"), "taken");
assert.equal(await playerFor(db, c), "player-c");

console.log("playercode ok");
