-- STREAMS 계정 (docs/streams-api.md "계정"): 아이디 · 비밀번호로 익명 playerId 하나를 묶는다.
-- 다른 기기에서 로그인하면 그 playerId 를 받아 쓰므로 레이팅과 판 기록이 이어진다.
-- 비밀번호는 PBKDF2-SHA256 해시만 둔다 (worker/streams/account.ts). 이메일 같은 개인 정보는 받지 않는다.
CREATE TABLE streams_accounts (
  username    TEXT PRIMARY KEY,         -- 소문자 · 숫자 · _ 3~16자
  player_id   TEXT NOT NULL UNIQUE,     -- 가입할 때 그 기기의 익명 id (웹 localStorage · Unity PlayerPrefs)
  pw_hash     TEXT NOT NULL,            -- pbkdf2-sha256$반복$salt$hash (base64)
  created_at  TEXT NOT NULL
);
