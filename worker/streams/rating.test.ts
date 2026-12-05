// rating.ts 확인: 눈금·갱신·자동 매칭, 그리고 마이그레이션 전체를 올린 SQLite 에서 끝난 판 반영 규칙.
//   node worker/streams/rating.test.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { applyGame, LADDER, PRIOR_GAMES, ratingOf, rateFinished, readRating, START_MEAN, suggestLevel, updateMean, view } from "./rating.ts";

// 눈금: 사다리 점에서는 그 단계 레이팅, 출발점 960, 점수가 오르면 레이팅도 오른다 (양 끝 밖도)
for (const l of LADDER) assert.equal(ratingOf(l.mean), l.rating);
assert.equal(ratingOf(START_MEAN), 960);
for (let x = 0; x < 70; x += 0.5) assert.ok(ratingOf(x + 0.5) >= ratingOf(x), `monotone at ${x}`);
assert.ok(ratingOf(60) > 1327 && ratingOf(10) < 743);

// 갱신: 처음 12판은 사람 평균 8판어치를 섞은 평균 그대로, 그 뒤로는 1/20 씩
let m = START_MEAN, sum = 0;
for (let n = 0; n < 12; n++) {
  const x = 20 + 3 * n;
  m = updateMean(m, n, x);
  sum += x;
  assert.ok(Math.abs(m - (PRIOR_GAMES * START_MEAN + sum) / (PRIOR_GAMES + n + 1)) < 1e-9, `posterior mean at ${n + 1} games`);
}
assert.equal(updateMean(30, 40, 50), 31);

// 자동 매칭: 가장 가까운 단계 (보통/입문 경계 871.5)
assert.equal(suggestLevel(871), 1);
assert.equal(suggestLevel(872), 2);
assert.equal(suggestLevel(960), 2);
assert.equal(suggestLevel(1186), 3);
assert.equal(suggestLevel(1187), 4);
assert.equal(suggestLevel(2000), 5);
assert.deepEqual(view(0, START_MEAN), { rating: 960, games: 0, provisional: true, suggestedLevel: 2 });
assert.equal(view(10, START_MEAN).provisional, false);

// D1 흉내: node:sqlite 에 migrations/ 전부를 올리고 D1 의 prepare/bind/first/run 만 맞춘다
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

const now = "2026-12-05T00:00:00.000Z";
let seq = 0;
/** 끝난 판 하나 (20턴). opts 로 규칙 위반을 만든다 */
function game(playerId: string | null, score: number, opts: { client?: string; replay?: boolean; turns?: number; status?: string } = {}) {
  const id = `g${seq++}`;
  sqlite.prepare(`INSERT INTO streams_games (id, token, player_id, level, ai_model, deck, player_board, ai_board, turn, player_score, ai_score, status, client, created_at, finished_at)
                  VALUES (?, '', ?, 2, 'm', '[]', '[]', '[]', 20, ?, 30, ?, ?, ?, ?)`).run(id, playerId, score, opts.status ?? "finished", opts.client ?? "web/1", now, now);
  for (let t = 0; t < (opts.turns ?? 20); t++)
    sqlite.prepare("INSERT INTO streams_turns (game_id, turn, card, player_slot, ai_slot, think_ms, created_at, attempts) VALUES (?, ?, 1, ?, ?, 900, ?, ?)")
      .run(id, t, t, t, now, opts.replay && t === 5 ? 2 : 1);
  return id;
}

// 첫 판: 31.25 + (x − 31.25)/9
const first = await rateFinished(db, game("p1", 49), now);
assert.ok(first);
assert.equal(first.games, 1);
assert.equal(first.rating, ratingOf(START_MEAN + (49 - START_MEAN) / 9));
assert.equal(first.delta, first.rating - 960);
assert.equal(first.provisional, true);
const second = await rateFinished(db, game("p1", 13), now);
assert.equal(second!.games, 2);
assert.ok(second!.delta < 0);
assert.deepEqual(await readRating(db, "p1"), { rating: second!.rating, games: 2, provisional: true, suggestedLevel: second!.suggestedLevel });

// 세지 않는 판: 옛 토큰으로 다시 둔 턴, 에디터, 익명 id 없음, 턴 기록이 모자람, 안 끝남
assert.equal(await rateFinished(db, game("p1", 60, { replay: true }), now), null);
assert.equal(await rateFinished(db, game("p1", 60, { client: "unity-editor/0.1.0" }), now), null);
assert.equal(await rateFinished(db, game(null, 60), now), null);
assert.equal(await rateFinished(db, game("p1", 60, { turns: 19 }), now), null);
assert.equal(await rateFinished(db, game("p1", 60, { status: "playing" }), now), null);
assert.equal((await readRating(db, "p1")).games, 2);

// 판이 없는 사람은 출발점, 다른 사람과 섞이지 않는다
assert.deepEqual(await readRating(db, "nobody"), view(0, START_MEAN));
const other = await applyGame(db, "p2", 31.25, now);
assert.deepEqual([other.games, other.rating, other.delta], [1, 960, 0]);

console.log("rating ok");
