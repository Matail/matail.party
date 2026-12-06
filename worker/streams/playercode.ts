// 기록 코드 (docs/streams-api.md "기록 코드"): 익명 playerId 하나에 짧은 코드 하나.
// 다른 기기에서 코드를 넣으면 그 playerId 를 받아 자기 것으로 쓴다 → 레이팅·판 기록이 이어진다.
// 글자는 방 코드와 같다 (헷갈리는 0·O·1·I·L 뺌). 8자 = 31^8 ≈ 8.5e11 가지, 요청은 IP 당 제한(CODE_LIMIT).

import { CODE_CHARS } from "./room.ts";

export const PLAYER_CODE_LEN = 8;

export function newPlayerCode(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(PLAYER_CODE_LEN)), (v) => CODE_CHARS[v % CODE_CHARS.length]).join("");
}

/** 사람이 적은 코드 → 저장 모양 (대문자, 대시·공백 없이). 아니면 null */
export function normPlayerCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return code.length === PLAYER_CODE_LEN && [...code].every((c) => CODE_CHARS.includes(c)) ? code : null;
}

/** 보여 줄 모양: ABCD-EFGH */
export const formatPlayerCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** 이 playerId 의 코드. 없으면 만든다 — 코드가 겹치거나 같은 id 로 동시에 만들면 INSERT 가 무시되니 다시 읽는다 */
export async function codeFor(db: D1Database, playerId: string, now: string): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const row = await db.prepare("SELECT code FROM streams_player_codes WHERE player_id = ?").bind(playerId).first<{ code: string }>();
    if (row) return row.code;
    await db.prepare("INSERT OR IGNORE INTO streams_player_codes (code, player_id, created_at) VALUES (?, ?, ?)")
      .bind(newPlayerCode(), playerId, now).run();
  }
  throw new Error("no free player code");
}

/** 코드의 playerId. 없는 코드면 null */
export async function playerFor(db: D1Database, code: string): Promise<string | null> {
  const row = await db.prepare("SELECT player_id FROM streams_player_codes WHERE code = ?").bind(code).first<{ player_id: string }>();
  return row?.player_id ?? null;
}
