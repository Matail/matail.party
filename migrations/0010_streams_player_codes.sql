-- 기록 코드: 다른 기기에서 같은 익명 player_id 로 이어서 두게 하는 짧은 코드 (docs/streams-api.md "기록 코드", worker/streams/playercode.ts)
-- 이름 같은 개인 정보는 받지 않는다. 코드를 아는 사람은 그 player_id 로 둘 수 있다 (비밀번호가 아니다).
CREATE TABLE streams_player_codes (
  code        TEXT PRIMARY KEY,         -- 8자, room.ts CODE_CHARS (대시 없이 저장, 보여 줄 때 ABCD-EFGH)
  player_id   TEXT NOT NULL UNIQUE,     -- 익명 id (웹 localStorage · Unity PlayerPrefs)
  created_at  TEXT NOT NULL
);
