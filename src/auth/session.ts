import type { KeyProblem } from "../engine/openrouter";
import type { Sealer } from "./seal";

// OpenRouter sign-in, done on the server (Backend-for-Frontend). The browser
// never sees the player's key: the Worker keeps it in a sealed, HttpOnly
// cookie, and nothing is stored on our side.
//
//   GET  /api/auth/start?return=/…    → sets a short-lived PKCE cookie, redirects to OpenRouter
//   GET  /api/auth/callback  → checks state, swaps the code for a key, checks the key
//                              has a limit and an expiry, sets the session cookie,
//                              and goes back to the page sign-in started from
//   GET  /api/auth/me        → { connected, limitRemaining, expiresAt, error? }
//   POST /api/auth/signout   → clears the session cookie

export interface AuthDeps {
  sealer: Sealer;
  // OpenRouter's consent page and API, injectable for tests and local dev.
  authUrl?: string;
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface Session {
  key: string;
  expiresAt: number;
  // Hash of the OpenRouter user id (or of a random id when OpenRouter gave none): ties a paused game to its player.
  owner: string;
  // The owner hash came from a real OpenRouter user id, so it's the same at every sign-in.
  identified: boolean;
}

const SESSION = "__Host-tq_session";
const PKCE = "__Host-tq_pkce";
const PKCE_TTL_MS = 10 * 60_000;
const MAX_SESSION_MS = 24 * 60 * 60_000;
const ME_CACHE_MS = 30_000;

export const KEY_REQUEST = { limit: "2", expiration: "1-day", key_label: "20 Questions" };

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (s: string) => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const cookie = (name: string, value: string, maxAgeS: number, sameSite: "Strict" | "Lax") =>
  `${name}=${value}; Max-Age=${maxAgeS}; Path=/; Secure; HttpOnly; SameSite=${sameSite}`;
export const clearSession = () => cookie(SESSION, "", 0, "Strict");
const clearPkce = () => cookie(PKCE, "", 0, "Lax");

const noStore = { "Cache-Control": "no-store" };

const redirect = (to: string, cookies: string[]) => {
  const h = new Headers({ Location: to, ...noStore });
  for (const c of cookies) h.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers: h });
};

const json = (data: unknown, cookies: string[] = []) => {
  const h = new Headers({ "Content-Type": "application/json", ...noStore });
  for (const c of cookies) h.append("Set-Cookie", c);
  return new Response(JSON.stringify(data), { status: 200, headers: h });
};

const timingSafeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

const apiBase = (d: AuthDeps) => d.apiBase ?? "https://openrouter.ai/api/v1";
const doFetch = (d: AuthDeps): typeof fetch => d.fetch ?? globalThis.fetch.bind(globalThis);
const now = (d: AuthDeps) => (d.now ?? Date.now)();

export async function readSession(req: Request, d: AuthDeps): Promise<Session | null> {
  const token = readCookie(req, SESSION);
  if (!token) return null;
  const s = await d.sealer.unseal<{ k?: unknown; kexp?: unknown; o?: unknown; u?: unknown }>(token, "session", now(d));
  if (!s || typeof s.k !== "string" || typeof s.kexp !== "number" || s.kexp <= now(d) || typeof s.o !== "string" || !s.o) return null;
  return { key: s.k, expiresAt: s.kexp, owner: s.o, identified: s.u === 1 };
}

// What OpenRouter says about a key. Never includes the key.
type KeyInfo = { ok: true; limit: number | null; limitRemaining: number | null; expiresAt: number | null } | { ok: false; problem: KeyProblem | "unavailable" };

async function keyInfo(key: string, d: AuthDeps): Promise<KeyInfo> {
  let res: Response;
  try {
    res = await doFetch(d)(`${apiBase(d)}/key`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
  } catch {
    return { ok: false, problem: "unavailable" };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, problem: "key_invalid" };
  if (res.status === 402) return { ok: false, problem: "key_out_of_credit" };
  if (!res.ok) return { ok: false, problem: "unavailable" };
  const data = ((await res.json().catch(() => null)) as { data?: Record<string, unknown> } | null)?.data ?? {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const exp = typeof data.expires_at === "string" ? Date.parse(data.expires_at) : NaN;
  return { ok: true, limit: num(data.limit), limitRemaining: num(data.limit_remaining), expiresAt: Number.isFinite(exp) ? exp : null };
}

/** Where to land after sign-in: only a path on this site ("/…", never "//…" or "/\\…"), so never another site. */
export function returnPath(raw: unknown): string {
  return typeof raw === "string" &&
    raw.startsWith("/") &&
    !raw.startsWith("//") &&
    !raw.startsWith("/\\") &&
    raw.length <= 1000 &&
    !/[\u0000-\u001f\u007f]/.test(raw)
    ? raw
    : "/";
}

/** `back` with `connect=<code>` added to its query, so the page can say why sign-in failed. */
export function withConnect(back: string, code: string): string {
  const i = back.indexOf("?");
  const c = `connect=${encodeURIComponent(code)}`;
  return i < 0 ? `${back}?${c}` : `${back.slice(0, i)}?${c}&${back.slice(i + 1)}`;
}

async function start(req: Request, d: AuthDeps): Promise<Response> {
  const verifier = random();
  const state = random();
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const back = returnPath(new URL(req.url).searchParams.get("return"));
  const pkce = await d.sealer.seal({ v: verifier, s: state, r: back }, "pkce", now(d) + PKCE_TTL_MS, now(d));
  const callback = `${new URL(req.url).origin}/api/auth/callback`;
  const to = `${d.authUrl ?? "https://openrouter.ai/auth"}?${new URLSearchParams({
    callback_url: callback,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    ...KEY_REQUEST,
  })}`;
  return redirect(to, [cookie(PKCE, pkce, PKCE_TTL_MS / 1000, "Lax")]);
}

// Back to the page sign-in started from (Home if unknown); `connect=<code>` tells it why sign-in failed.
const failed = (code: string, back = "/") => redirect(withConnect(back, code), [clearPkce()]);

async function callback(req: Request, d: AuthDeps): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const code = q.get("code");
  const state = q.get("state");
  const token = readCookie(req, PKCE);
  const pkce = token ? await d.sealer.unseal<{ v?: unknown; s?: unknown; r?: unknown }>(token, "pkce", now(d)) : null;
  if (!pkce || typeof pkce.v !== "string" || typeof pkce.s !== "string" || !state || !timingSafeEqual(state, pkce.s)) return failed("bad_state");
  const back = returnPath(pkce.r);
  if (!code || code.length > 1000) return failed("denied", back);

  let key: string | undefined;
  let userId: string | undefined;
  try {
    const res = await doFetch(d)(`${apiBase(d)}/auth/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, code_verifier: pkce.v, code_challenge_method: "S256" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { key?: unknown; user_id?: unknown } | null;
      if (typeof body?.key === "string" && body.key) key = body.key;
      if (typeof body?.user_id === "string" && body.user_id) userId = body.user_id;
    }
  } catch {}
  if (!key) return failed("failed", back);

  // Users can drop the limit or the expiry on OpenRouter's consent screen; such a key isn't used.
  const info = await keyInfo(key, d);
  if (!info.ok) return failed("failed", back);
  if (info.limit === null || info.expiresAt === null) return failed("needs_limit", back);
  const left = info.expiresAt - now(d);
  if (left <= 0) return failed("failed", back);
  const expiresAt = Math.min(info.expiresAt, now(d) + MAX_SESSION_MS);
  const session = await d.sealer.seal({ k: key, kexp: expiresAt, o: await sha256(`owner:${userId ?? random()}`), ...(userId ? { u: 1 } : {}) }, "session", expiresAt, now(d));
  return redirect(back, [clearPkce(), cookie(SESSION, session, Math.floor((expiresAt - now(d)) / 1000), "Strict")]);
}

// Briefly cached per key (by hash), so Home's polling doesn't hit OpenRouter every time.
const meCache = new Map<string, { at: number; info: KeyInfo }>();

async function me(req: Request, d: AuthDeps): Promise<Response> {
  const s = await readSession(req, d);
  if (!s) return json({ connected: false, limitRemaining: null, expiresAt: null }, readCookie(req, SESSION) ? [clearSession()] : []);
  const id = await sha256(s.key);
  let hit = meCache.get(id);
  if (!hit || now(d) - hit.at > ME_CACHE_MS) {
    hit = { at: now(d), info: await keyInfo(s.key, d) };
    if (meCache.size > 1000) meCache.clear();
    meCache.set(id, hit);
  }
  const info = hit.info;
  const expiresAt = new Date(s.expiresAt).toISOString();
  if (!info.ok && info.problem === "key_invalid") {
    meCache.delete(id);
    return json({ connected: false, limitRemaining: null, expiresAt: null, error: "key_invalid" }, [clearSession()]);
  }
  if (!info.ok && info.problem === "key_out_of_credit") return json({ connected: true, limitRemaining: 0, expiresAt, error: "key_out_of_credit" });
  const limitRemaining = info.ok ? info.limitRemaining : null;
  if (limitRemaining !== null && limitRemaining <= 0) return json({ connected: true, limitRemaining: 0, expiresAt, error: "key_out_of_credit" });
  return json({ connected: true, limitRemaining, expiresAt });
}

// Routes under /api/auth/. Returns null for anything else.
export async function handleAuth(req: Request, path: string, d: AuthDeps): Promise<Response | null> {
  if (req.method === "GET" && path === "/api/auth/start") return start(req, d);
  if (req.method === "GET" && path === "/api/auth/callback") return callback(req, d);
  if (req.method === "GET" && path === "/api/auth/me") return me(req, d);
  if (req.method === "POST" && path === "/api/auth/signout") return json({ connected: false }, [clearSession()]);
  return null;
}
