// 계정 (docs/streams-api.md "계정"): 아이디 · 비밀번호 하나에 익명 playerId 하나.
// 가입하면 그 기기의 playerId 가 아이디에 묶이고, 다른 기기에서 로그인하면 그 playerId 를 받아 쓴다.
// 비밀번호는 PBKDF2-SHA256 (Web Crypto). 반복 횟수는 해시 문자열에 같이 두어 나중에 올릴 수 있다.
// 50,000회 ≈ 6ms CPU — Workers 무료 플랜 요청당 10ms 안에 들게 골랐다. 대신 로그인 · 가입은 IP 당 제한(AUTH_LIMIT).

export const PW_ITERATIONS = 50_000;
export const PW_MIN = 8, PW_MAX = 64;

/** 사람이 적은 아이디 → 저장 모양 (소문자). 소문자 · 숫자 · _ 3~16자가 아니면 null */
export function normUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().toLowerCase();
  return /^[a-z0-9_]{3,16}$/.test(name) ? name : null;
}

export const validPassword = (raw: unknown): raw is string =>
  typeof raw === "string" && [...raw].length >= PW_MIN && [...raw].length <= PW_MAX;

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

/** 저장할 해시: pbkdf2-sha256$반복$salt$hash */
export async function hashPassword(password: string, iterations = PW_ITERATIONS): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${iterations}$${b64(salt)}$${b64(await pbkdf2(password, salt, iterations))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, it, salt, hash] = stored.split("$");
  if (alg !== "pbkdf2-sha256" || !salt || !hash) return false;
  const want = unb64(hash), got = await pbkdf2(password, unb64(salt), Number(it));
  let diff = want.length ^ got.length; // 길이가 달라도 끝까지 비교 (시간으로 새지 않게)
  for (let i = 0; i < want.length; i++) diff |= want[i] ^ (got[i] ?? 0);
  return diff === 0;
}

export type SignupResult = "ok" | "username taken" | "already registered";

/** 아이디를 만들어 playerId 에 묶는다. 같은 아이디나 같은 playerId 가 이미 있으면 만들지 않는다 */
export async function createAccount(db: D1Database, username: string, playerId: string, pwHash: string, now: string): Promise<SignupResult> {
  const r = await db.prepare("INSERT OR IGNORE INTO streams_accounts (username, player_id, pw_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(username, playerId, pwHash, now).run();
  if (r.meta.changes > 0) return "ok";
  const taken = await db.prepare("SELECT 1 AS x FROM streams_accounts WHERE username = ?").bind(username).first();
  return taken ? "username taken" : "already registered";
}

export async function findAccount(db: D1Database, username: string) {
  return db.prepare("SELECT player_id, pw_hash FROM streams_accounts WHERE username = ?").bind(username)
    .first<{ player_id: string; pw_hash: string }>();
}
