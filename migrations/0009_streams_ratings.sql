-- STREAMS 점수 기반 Elo 레이팅 (docs/streams-api.md "레이팅", worker/streams/rating.ts).
-- 익명 player_id 마다 판 점수의 줄인 평균 하나와 반영한 판 수만 둔다. 레이팅은 읽을 때 rating.ts 의 눈금(AI 단계 사다리)으로 계산한다 —
-- 사다리를 다시 맞춰도 저장값을 고칠 필요가 없다.
-- 반영하는 판은 streams_clean_games 를 통과한 판(끝까지 둔 AI 판, 에디터 아님, 옛 토큰으로 다시 둔 턴 없음)뿐이다.
CREATE TABLE streams_ratings (
  player_id  TEXT PRIMARY KEY,   -- 익명 id (웹 localStorage · Unity PlayerPrefs)
  games      INTEGER NOT NULL,   -- 반영한 판 수
  mean       REAL NOT NULL,      -- 줄인 평균 점수 m (처음 31.25)
  updated_at TEXT NOT NULL
);
