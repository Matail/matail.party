// account.ts 확인: 아이디 · 비밀번호 규칙, 해시 · 검증, 마이그레이션 전체를 올린 SQLite 에서 가입 · 찾기.
//   node worker/streams/account.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAccount, findAccount, hashPassword, normUsername, PW_ITERATIONS, validPassword, verifyPassword } from "./account.ts";

// 아이디: 앞뒤 공백 · 대문자는 정리하고, 글자나 길이가 틀리면 null
assert.equal(normUsername("  Matail_01 "), "matail_01");
assert.equal(normUsername("ab"), null);                 // 2자
assert.equal(normUsername("a".repeat(17)), null);       // 17자
assert.equal(normUsername("한글아이디"), null);
assert.equal(normUsername("no-dash"), null);
assert.equal(normUsername(1234), null);

// 비밀번호: 8~64자 (글자 수로 센다)
assert.ok(validPassword("12345678"));
assert.ok(!validPassword("1234567"));
assert.ok(validPassword("가".repeat(64)));
assert.ok(!validPassword("a".repeat(65)));
assert.ok(!validPassword(12345678));

// 해시: 형식, 같은 비밀번호라도 salt 가 달라 해시가 다르다, 맞는 비밀번호만 통과
const h1 = await hashPassword("correct horse");
const h2 = await hashPassword("correct horse");
assert.match(h1, new RegExp(`^pbkdf2-sha256\\$${PW_ITERATIONS}\\$[A-Za-z0-9+/=]+\\$[A-Za-z0-9+/=]+$`));
assert.notEqual(h1, h2);
assert.ok(await verifyPassword("correct horse", h1));
assert.ok(await verifyPassword("correct horse", h2));
assert.ok(!(await verifyPassword("correct horsE", h1)));
assert.ok(!(await verifyPassword("correct horse", "plain$text")));
// 반복 횟수를 바꿔도 저장된 값대로 검증한다 (나중에 올려도 옛 해시가 통한다)
assert.ok(await verifyPassword("pw-123456", await hashPassword("pw-123456", 1000)));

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
assert.equal(await createAccount(db, "alice", "pid-a", h1, now), "ok");
assert.equal(await createAccount(db, "alice", "pid-b", h1, now), "username taken");    // 같은 아이디
assert.equal(await createAccount(db, "alice2", "pid-a", h1, now), "already registered"); // 이 기기 id 는 이미 다른 아이디에
assert.equal(await createAccount(db, "bob", "pid-b", h2, now), "ok");

const a = await findAccount(db, "alice");
assert.equal(a?.player_id, "pid-a");
assert.ok(await verifyPassword("correct horse", a!.pw_hash));
assert.equal(await findAccount(db, "nobody"), null);

console.log("account ok");
