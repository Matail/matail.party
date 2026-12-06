// STREAMS API — 계약 전체는 docs/streams-api.md
//   POST /api/streams/start  { level | "auto", playerId? }  → { gameId, token, level, levelName, turn, card }
//   POST /api/streams/move   { token, slot, thinkMs? }       → { token, aiSlot, turn, playerScore, aiScore, nextCard | finished (+ rating) }
//   POST /api/streams/rating { playerId }                    → { rating, games, provisional, suggestedLevel, levels }  (점수 기반 Elo, rating.ts)
//   POST /api/streams/signup { username, password, playerId } · /login { username, password } → { username, playerId }  (계정, account.ts)
//   POST /api/streams/events { sessionId?, playerId?, events } → 202 { accepted }   (행동 기록, events.ts)
//   GET  /api/streams/stats · /api/streams/live(웹소켓)                              (실시간 통계, stats.ts)
//   POST /api/streams/rooms · /rooms/{code}/join, GET /rooms/{code}/ws(웹소켓)      (멀티 방, room.ts · roomdo.ts)
// 요청 헤더 x-streams-client (예: web/1, unity-webgl/0.1.0) 는 streams_games.client 에 남는다 (client.ts).
// 게임 상태(덱 포함)는 암호화 토큰(state.ts)으로 클라이언트가 들고 다니고, 클라이언트는 지금 카드 한 장만 본다.
// 응답을 먼저 보내고 D1 기록은 waitUntil 로 뒤에서 쓴다 — 수마다 DB 왕복을 기다리지 않는다.
// 뒤에서 쓰는 기록은 순서가 뒤바뀌어도 되게: 턴 기록은 INSERT 만, 게임 결과는 끝날 때 한 번.
// 관리자 설정 streams/collect 가 false 면 게임은 그대로 되지만 D1 기록·실시간 집계를 남기지 않는다 (판 단위: 토큰의 rec).

import { LEVELS, PolicyNet, StreamsAI, type Level, type ManifestEntry } from "./ai.ts";
import { clientOf, originAllowed } from "./client.ts";
import { insertEvents, parseEvents } from "./events.ts";
import type { StatsHub } from "./statshub.ts";
import type { StreamsRoom } from "./roomdo.ts";
import { CODE_CHARS, CODE_LEN, cleanName, normCode } from "./room.ts";
import { N, newDeck, score } from "./game.ts";
import { createAccount, findAccount, hashPassword, normUsername, validPassword, verifyPassword } from "./account.ts";
import { LADDER, rateFinished, readRating, START_MEAN, view } from "./rating.ts";
import { open, seal, type GameState } from "./state.ts";
import { setting } from "../settings.ts";

export interface Env {
  DB: D1Database;
  MODELS: KVNamespace;
  STREAMS_KEY: string;
  STATS: DurableObjectNamespace<StatsHub>;
  ROOMS: DurableObjectNamespace<StreamsRoom>;
  ROOM_LIMIT: RateLimit;
  AUTH_LIMIT: RateLimit;
}

/** 실시간 통계는 한 곳(DO 하나)에 모은다 */
export const hub = (env: Env) => env.STATS.get(env.STATS.idFromName("global"));

const AI_MODEL = "v17-pikl-dist2";
let aiPromise: Promise<StreamsAI> | null = null;

export function loadAI(env: Env): Promise<StreamsAI> {
  aiPromise ??= (async () => {
    // 가중치는 바뀌지 않으므로 엣지 캐시를 길게 (기본 60초면 새 isolate 마다 원본에서 다시 받음)
    const cacheTtl = 86400;
    const [manifest, human, sgaz] = await Promise.all([
      env.MODELS.get<Record<string, ManifestEntry[]>>("streams/v2/manifest.json", { type: "json", cacheTtl }),
      env.MODELS.get("streams/human_bc.bin", { type: "arrayBuffer", cacheTtl }),
      env.MODELS.get("streams/v2/sgaz_dist2.bin", { type: "arrayBuffer", cacheTtl }),
    ]);
    if (!manifest || !human || !sgaz) throw new Error("model files missing in KV");
    return new StreamsAI(new PolicyNet(human, manifest.human_bc), new PolicyNet(sgaz, manifest.sgaz_dist2));
  })().catch((e) => {
    aiPromise = null;
    throw e;
  });
  return aiPromise;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const randomId = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

function background(ctx: ExecutionContext, write: Promise<unknown>) {
  ctx.waitUntil(write.catch((e) => console.error("streams db write failed", e)));
}

const collecting = (env: Env) => setting(env.DB, "streams", "collect", true);

async function start(req: Request, env: Env, ctx: ExecutionContext) {
  const body = (await req.json().catch(() => ({}))) as { level?: number | "auto"; playerId?: string };
  const playerId = typeof body.playerId === "string" ? body.playerId.slice(0, 64) : null;
  const level = (body.level === "auto" ? await autoLevel(env, playerId) : Number(body.level)) as Level;
  if (!(level in LEVELS)) return json({ error: 'level must be 1~5 or "auto"' }, 400);
  const state: GameState = { id: randomId(12), level, deck: newDeck(), pb: Array(N).fill(0), ab: Array(N).fill(0), turn: 0 };
  if (await collecting(env)) {
    const empty = JSON.stringify(state.pb);
    // token 컬럼은 서버 상태 방식일 때 쓰던 것 — 이제 비워 둔다
    background(ctx, env.DB.prepare(
      `INSERT INTO streams_games (id, token, player_id, level, ai_model, deck, player_board, ai_board, client, created_at)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(state.id, playerId, level, AI_MODEL, JSON.stringify(state.deck), empty, empty, clientOf(req), new Date().toISOString()).run());
    background(ctx, hub(env).started(state.id, clientOf(req)));
  } else {
    state.rec = false;
  }
  return json({ gameId: state.id, token: await seal(state, env.STREAMS_KEY), level, levelName: LEVELS[level].name, turn: 0, card: state.deck[0] });
}

/** 자동 매칭: 레이팅이 가장 가까운 단계. 기록이 없거나 읽지 못하면 출발점의 단계(보통) */
async function autoLevel(env: Env, playerId: string | null): Promise<Level> {
  const fallback = view(0, START_MEAN).suggestedLevel;
  if (!playerId) return fallback;
  return readRating(env.DB, playerId).then((r) => r.suggestedLevel, (e) => (console.error("streams rating read failed", e), fallback));
}

async function move(req: Request, env: Env, ctx: ExecutionContext) {
  const body = (await req.json().catch(() => ({}))) as { token?: string; slot?: number; thinkMs?: number };
  const g = await open(String(body.token ?? ""), env.STREAMS_KEY);
  if (!g) return json({ error: "game not found" }, 404);
  if (g.turn >= N) return json({ error: "game finished" }, 409);
  const slot = Number(body.slot);
  if (!Number.isInteger(slot) || slot < 0 || slot >= N || g.pb[slot] !== 0) return json({ error: "invalid slot" }, 400);

  const card = g.deck[g.turn];
  const t0 = Date.now();
  const ai = await loadAI(env);
  const aiMs = Date.now() - t0;
  const aiSlot = ai.choose(g.ab, card, g.level as Level);
  const next: GameState = { ...g, pb: [...g.pb], ab: [...g.ab], turn: g.turn + 1 };
  next.pb[slot] = card;
  next.ab[aiSlot] = card;
  const finished = next.turn === N;
  const ps = score(next.pb), as = score(next.ab);
  const thinkMs = Number.isFinite(body.thinkMs) ? Math.max(0, Math.round(body.thinkMs!)) : null;

  const write = g.rec !== false ? record(env, ctx, req, g, next, card, slot, aiSlot, thinkMs) : null;
  // 마지막 수만 기록을 기다려 레이팅을 반영하고 응답에 싣는다
  const rating = finished && write ? await rateAfter(env, g.id, write) : null;

  const res = json({
    token: await seal(next, env.STREAMS_KEY), aiSlot, turn: next.turn, playerScore: ps, aiScore: as,
    ...(finished ? { finished: true, ...(rating ? { rating } : {}) } : { nextCard: g.deck[next.turn] }),
  });
  res.headers.set("server-timing", `model;dur=${aiMs}`);
  return res;
}

/** 한 수를 D1 과 실시간 집계에 남긴다 (응답 뒤에). D1 쓰기를 돌려준다 — 마지막 수는 레이팅 때문에 기다린다 */
function record(env: Env, ctx: ExecutionContext, req: Request, g: GameState, next: GameState, card: number, slot: number, aiSlot: number, thinkMs: number | null): Promise<D1Result[]> {
  const finished = next.turn === N;
  const ps = score(next.pb), as = score(next.ab), now = new Date().toISOString();
  // 옛 토큰으로 같은 턴을 다시 두면 처음 기록을 유지하고 attempts 만 올린다 (분석에서 제외용)
  const writes = [env.DB.prepare(
    `INSERT INTO streams_turns (game_id, turn, card, player_slot, ai_slot, think_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (game_id, turn) DO UPDATE SET attempts = attempts + 1`,
  ).bind(g.id, g.turn, card, slot, aiSlot, thinkMs, now)];
  if (finished) {
    writes.push(env.DB.prepare(
      `UPDATE streams_games SET player_board = ?, ai_board = ?, turn = ?, status = 'finished',
         player_score = ?, ai_score = ?, finished_at = ? WHERE id = ? AND status = 'playing'`,
    ).bind(JSON.stringify(next.pb), JSON.stringify(next.ab), N, ps, as, now, g.id));
  }
  const write = env.DB.batch(writes);
  background(ctx, write);
  // 실시간 통계: 첫 수(어느 칸에 먼저 두나)와 판 결과만. 옛 토큰으로 다시 보낸 수는 허브가 판 id 로 걸러 낸다
  if (g.turn === 0) background(ctx, hub(env).first(g.id, card, slot, clientOf(req)));
  if (finished) background(ctx, hub(env).finished({ id: g.id, level: g.level, me: ps, ai: as, client: clientOf(req) }));
  return write;
}

/** 끝난 판의 레이팅 반영. 이 요청이 판을 끝냈을 때만 (옛 토큰으로 다시 끝내면 판 상태가 이미 finished 라 건너뛴다).
 *  레이팅이 실패해도(예: 마이그레이션 0009 전) 게임 응답은 그대로 간다 */
async function rateAfter(env: Env, id: string, write: Promise<D1Result[]>) {
  try {
    const results = await write;
    if (results[1]?.meta.changes !== 1) return null;
    return await rateFinished(env.DB, id);
  } catch (e) {
    console.error("streams rating failed", e);
    return null;
  }
}

async function rating(req: Request, env: Env) {
  const body = (await req.json().catch(() => ({}))) as { playerId?: string };
  const playerId = typeof body.playerId === "string" ? body.playerId.slice(0, 64) : "";
  if (!playerId) return json({ error: "playerId required" }, 400);
  const levels = LADDER.map((l) => ({ level: l.level, name: LEVELS[l.level].name, rating: l.rating }));
  try {
    return json({ ...(await readRating(env.DB, playerId)), levels });
  } catch (e) {
    console.error("streams rating read failed", e);
    return json({ error: "rating unavailable" }, 503);
  }
}

// ── 계정 (docs/streams-api.md "계정") — 비밀번호 맞히기를 막으려고 둘 다 IP 당 제한 ──

const authLimited = async (req: Request, env: Env) =>
  !(await env.AUTH_LIMIT.limit({ key: req.headers.get("cf-connecting-ip") ?? "local" })).success;

type AuthBody = { username?: unknown; password?: unknown; playerId?: unknown };

/** 가입: 아이디를 만들어 지금 기기의 playerId 에 묶는다 (지금 레이팅이 그대로 이어진다) */
async function signup(req: Request, env: Env) {
  const body = (await req.json().catch(() => ({}))) as AuthBody;
  const username = normUsername(body.username);
  if (!username) return json({ error: "invalid username" }, 400);
  if (!validPassword(body.password)) return json({ error: "invalid password" }, 400);
  const playerId = typeof body.playerId === "string" ? body.playerId.slice(0, 64) : "";
  if (!playerId) return json({ error: "playerId required" }, 400);
  if (await authLimited(req, env)) return json({ error: "too many requests" }, 429);
  const r = await createAccount(env.DB, username, playerId, await hashPassword(body.password), new Date().toISOString());
  return r === "ok" ? json({ username, playerId }) : json({ error: r }, 409);
}

/** 로그인: 아이디의 playerId 를 돌려준다. 클라이언트는 그것을 저장하고 앞으로 그것으로 요청한다 */
async function login(req: Request, env: Env) {
  const body = (await req.json().catch(() => ({}))) as AuthBody;
  const username = normUsername(body.username);
  if (!username || typeof body.password !== "string") return json({ error: "wrong username or password" }, 401);
  if (await authLimited(req, env)) return json({ error: "too many requests" }, 429);
  const acc = await findAccount(env.DB, username);
  if (!acc || !(await verifyPassword(body.password.slice(0, 256), acc.pw_hash))) return json({ error: "wrong username or password" }, 401);
  return json({ username, playerId: acc.player_id });
}

async function events(req: Request, env: Env, ctx: ExecutionContext) {
  const batch = parseEvents(await req.json().catch(() => null));
  if (typeof batch === "string") return json({ error: batch }, 400);
  if (!(await collecting(env))) return json({ accepted: 0 }, 202);
  if (batch.rows.length > 0) background(ctx, env.DB.batch(insertEvents(env.DB, batch, clientOf(req), new Date().toISOString())));
  return json({ accepted: batch.rows.length }, 202);
}

// ── 멀티 방 (docs/streams-api.md "멀티 (방)") ──

const roomStub = (env: Env, code: string) => env.ROOMS.get(env.ROOMS.idFromName(code));

function newCode(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(CODE_LEN)), (v) => CODE_CHARS[v % CODE_CHARS.length]).join("");
}

async function seatRequest(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { name?: unknown; playerId?: unknown };
  return { name: cleanName(body.name), playerId: typeof body.playerId === "string" ? body.playerId.slice(0, 64) : null };
}

async function createRoom(req: Request, env: Env) {
  const { name, playerId } = await seatRequest(req);
  if (!name) return json({ error: "invalid name" }, 400);
  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  if (!(await env.ROOM_LIMIT.limit({ key: ip })).success) return json({ error: "too many rooms" }, 429);
  // 코드가 겹치면(이미 있는 방) 다른 코드로
  for (let i = 0; i < 5; i++) {
    const code = newCode(), seatToken = randomId(16);
    const seat = await roomStub(env, code).create(code, name, playerId, clientOf(req), seatToken);
    if (seat !== null) return json({ code, seat, seatToken }, 201);
  }
  throw new Error("no free room code");
}

async function joinRoom(req: Request, env: Env, code: string) {
  const { name, playerId } = await seatRequest(req);
  if (!name) return json({ error: "invalid name" }, 400);
  const seatToken = randomId(16);
  const seat = await roomStub(env, code).join(name, playerId, clientOf(req), seatToken);
  if (typeof seat === "string") return json({ error: seat }, seat === "room not found" ? 404 : 409);
  return json({ code, seat, seatToken });
}

async function handleRooms(req: Request, env: Env, path: string): Promise<Response> {
  if (path === "/api/streams/rooms") return req.method === "POST" ? createRoom(req, env) : json({ error: "method not allowed" }, 405);
  const m = /^\/api\/streams\/rooms\/([^/]+)\/(join|ws)$/.exec(path);
  const code = m && normCode(m[1]);
  if (!m || !code) return json({ error: "room not found" }, 404);
  if (m[2] === "join") return req.method === "POST" ? joinRoom(req, env, code) : json({ error: "method not allowed" }, 405);
  if (req.headers.get("upgrade") !== "websocket") return json({ error: "expected websocket" }, 426);
  if (!originAllowed(req)) return json({ error: "origin not allowed" }, 403);
  return roomStub(env, code).fetch(req);
}

export async function handleStreams(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  if (path === "/api/streams/rooms" || path.startsWith("/api/streams/rooms/")) return handleRooms(req, env, path);
  if (req.method === "GET" && path === "/api/streams/live") return hub(env).fetch(req);
  if (req.method === "GET" && path === "/api/streams/stats") {
    const res = json(await hub(env).snapshot());
    res.headers.set("cache-control", "public, max-age=5");
    return res;
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (path === "/api/streams/start") return start(req, env, ctx);
  if (path === "/api/streams/move") return move(req, env, ctx);
  if (path === "/api/streams/events") return events(req, env, ctx);
  if (path === "/api/streams/rating") return rating(req, env);
  if (path === "/api/streams/signup") return signup(req, env);
  if (path === "/api/streams/login") return login(req, env);
  return json({ error: "not found" }, 404);
}
