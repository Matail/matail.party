// 점수 기반 Elo 레이팅과 AI 자동 매칭 — 계약은 docs/streams-api.md "레이팅".
// 근거·상수: 연구 저장소 v17 bound/notes/elo.md, bound/results/elo/ladder.json (개발 덱 5,000판, 같은 덱 승률).
//
// 사람과 AI 는 같은 덱을 따로 두므로 사람 점수는 상대 AI 와 무관하다. 그래서 판 점수의 줄인 평균 m 하나로 실력을 잰다.
//   m ← m + (x − m) / min(판수 + PRIOR_GAMES + 1, WINDOW),  처음 m = START_MEAN (사람 평균 점수)
//   레이팅 = g(m). g 는 AI 단계의 (평균 점수, Elo) 다섯 점을 이은 꺾은선 (양 끝은 끝 구간 기울기로 늘임)
// AI 단계와 같은 Elo 눈금이라 단계 L 과 둘 때 이길 확률 ≈ 1 / (1 + 10^((R_L − R)/400)). 자동 매칭은 R 에 가장 가까운 단계.
// D1 에는 m 과 판수만 둔다 — 사다리를 다시 맞추면 레이팅이 저장값 그대로 새 눈금을 따른다.

import type { Level } from "./ai.ts";

/** AI 단계 사다리: 개발 덱 평균 점수와 같은 덱 승률로 맞춘 Elo (보통 = 1000) */
export const LADDER: readonly { level: Level; mean: number; rating: number }[] = [
  { level: 1, mean: 22.4, rating: 743 },
  { level: 2, mean: 32.89, rating: 1000 },
  { level: 3, mean: 39.33, rating: 1114 },
  { level: 4, mean: 47.84, rating: 1258 },
  { level: 5, mean: 51.89, rating: 1327 },
];
export const START_MEAN = 31.25;   // 플레이 기록 1,655판의 사람 평균 점수 (레이팅 960)
export const PRIOR_GAMES = 8;      // 점수 평균의 한 판 ICC 0.115 → (1 − ICC)/ICC ≈ 8판어치 사람 평균 쪽으로 줄인다
export const WINDOW = 20;          // 판이 쌓이면 최근 약 20판을 따라간다
export const PROVISIONAL_GAMES = 10;

/** 줄인 평균 점수 → 레이팅 (정수) */
export function ratingOf(mean: number): number {
  const L = LADDER, k = L.length - 1;
  let i = 0;
  while (i < k - 1 && mean > L[i + 1].mean) i++;   // 구간 [i, i+1] (양 끝 밖은 끝 구간을 늘인다)
  const a = L[i], b = L[i + 1];
  return Math.round(a.rating + ((mean - a.mean) * (b.rating - a.rating)) / (b.mean - a.mean));
}

/** 판 하나(점수 score)를 반영한 새 평균. games 는 이 판 전까지 반영한 판 수 */
export function updateMean(mean: number, games: number, score: number): number {
  return mean + (score - mean) / Math.min(games + PRIOR_GAMES + 1, WINDOW);
}

/** 레이팅이 가장 가까운 AI 단계 */
export function suggestLevel(rating: number): Level {
  let best = LADDER[0];
  for (const l of LADDER) if (Math.abs(l.rating - rating) < Math.abs(best.rating - rating)) best = l;
  return best.level;
}

export type RatingView = { rating: number; games: number; provisional: boolean; suggestedLevel: Level };

export function view(games: number, mean: number): RatingView {
  const rating = ratingOf(mean);
  return { rating, games, provisional: games < PROVISIONAL_GAMES, suggestedLevel: suggestLevel(rating) };
}

type Row = { games: number; mean: number };

async function readRow(db: D1Database, playerId: string): Promise<Row | null> {
  return db.prepare("SELECT games, mean FROM streams_ratings WHERE player_id = ?").bind(playerId).first<Row>();
}

/** 지금 레이팅 (판이 없으면 출발점) */
export async function readRating(db: D1Database, playerId: string): Promise<RatingView> {
  const row = await readRow(db, playerId);
  return row ? view(row.games, row.mean) : view(0, START_MEAN);
}

/** 방금 끝난 판을 반영한다 — 학습 데이터와 같은 깨끗한 AI 판 규칙(streams_clean_games: 20턴 다 기록, 에디터 아님,
 *  옛 토큰으로 다시 둔 턴 없음)을 통과하고 익명 id 가 있을 때만. 아니면 null */
export async function rateFinished(db: D1Database, gameId: string, now?: string): Promise<(RatingView & { delta: number }) | null> {
  const g = await db.prepare("SELECT player_id, player_score FROM streams_clean_games WHERE id = ?").bind(gameId)
    .first<{ player_id: string | null; player_score: number }>();
  return g?.player_id ? applyGame(db, g.player_id, g.player_score, now) : null;
}

/** 끝난 판 하나를 반영한다. 같은 사람이 동시에 끝낸 판과 겹치면 판수로 비교해 다시 읽고 다시 쓴다 */
export async function applyGame(db: D1Database, playerId: string, score: number, now = new Date().toISOString()): Promise<RatingView & { delta: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await readRow(db, playerId);
    const games = row?.games ?? 0, mean = row?.mean ?? START_MEAN;
    const next = updateMean(mean, games, score);
    const write = row
      ? db.prepare("UPDATE streams_ratings SET games = ?, mean = ?, updated_at = ? WHERE player_id = ? AND games = ?").bind(games + 1, next, now, playerId, games)
      : db.prepare("INSERT INTO streams_ratings (player_id, games, mean, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT (player_id) DO NOTHING").bind(playerId, next, now);
    if ((await write.run()).meta.changes === 1) {
      const after = view(games + 1, next);
      return { ...after, delta: after.rating - ratingOf(mean) };
    }
  }
  throw new Error("rating update conflict");
}
