import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, UnsecuredJWT, type FetchImplementation, type JWK } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ACCESS_JWT_HEADER,
  JWKS_FAIL_COOLDOWN_MS,
  createAccessVerifier,
  hasSuspiciousPath,
  parseAccessConfig,
  resolveDebugAccess,
  type AccessCache,
  type AccessEnv,
  type AccessVerifier,
} from "../src/auth/access";
import type { JevClient } from "../src/engine/jev";
import { emptyUsage } from "../src/engine/types";
import { Caps } from "../src/relay/caps";
import { handleApi, type DebugApi, type GamesApi } from "../src/relay/handler";

const SITE = "https://twentyquestions.org";
const TEAM = "ganjoo";
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const AUD = "a".repeat(64);
const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

const ROUTES = [
  "/api/debug/live",
  "/api/debug/games?q=x",
  "/api/debug/things",
  "/api/debug/games/abc",
  "/api/debug/feedback",
  "/api/debug/feedback?game=abc",
  "/api/debug/bench/runs",
  "/api/debug/bench/games?season=season-3&run=full-1",
  "/api/debug/bench/game?season=season-3&run=full-1&id=g1",
];

const jev: JevClient = {
  async decide() {
    return { answers: {}, usage: emptyUsage() };
  },
};

const games: GamesApi = {
  start: async () => {},
  resume: async () => "ok",
  events: async () => new Response(""),
  access: async () => null,
  finished: async () => null,
};

const debug: DebugApi = {
  findGames: async () => [],
  things: async () => [],
  game: async () => ({ game: {}, result: {}, transcript: null }) as never,
  feedback: async () => [],
  benchRuns: async () => [],
  benchGames: async ({ season, run }) => ({ season, run, games: [], summary: { guessers: [], targets: [] } }),
  benchGame: async () => ({ id: "g1" }) as never,
};

function callDebug(path: string, debugAccess: AccessVerifier | undefined, init: RequestInit = {}) {
  return handleApi(new Request(`${SITE}${path}`, init), "1.2.3.4", {
    caps: new Caps(),
    games,
    jev,
    debug,
    debugAccess,
  });
}

let rsaKey: Awaited<ReturnType<typeof generateKeyPair>>;
let rsaOther: Awaited<ReturnType<typeof generateKeyPair>>;
let ecKey: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksData: { keys: JWK[] };

beforeAll(async () => {
  rsaKey = await generateKeyPair("RS256");
  rsaOther = await generateKeyPair("RS256");
  ecKey = await generateKeyPair("ES256");
  const rsaPub = { ...(await exportJWK(rsaKey.publicKey)), kid: "rsa-1", alg: "RS256", use: "sig" };
  const ecPub = { ...(await exportJWK(ecKey.publicKey)), kid: "ec-1", alg: "ES256", use: "sig" };
  jwksData = { keys: [rsaPub, ecPub] };
});

async function signAccessJwt(
  claims: Record<string, unknown> = {},
  opts: {
    alg?: "RS256" | "ES256";
    kid?: string;
    key?: CryptoKey;
    omitExp?: boolean;
  } = {},
) {
  const alg = opts.alg ?? "RS256";
  const kid = opts.kid ?? (alg === "ES256" ? "ec-1" : "rsa-1");
  const key = opts.key ?? (alg === "ES256" ? ecKey.privateKey : rsaKey.privateKey);
  const payload: Record<string, unknown> = {
    iss: ISSUER,
    aud: [AUD],
    email: "milind@example.com",
    iat: NOW_S - 60,
    nbf: NOW_S - 60,
    ...(opts.omitExp ? {} : { exp: NOW_S + 3600 }),
    ...claims,
  };
  return new SignJWT(payload).setProtectedHeader({ alg, kid, typ: "JWT" }).sign(key);
}

describe("parseAccessConfig", () => {
  it("accepts a valid team slug and AUD, normalizing case and whitespace", () => {
    const cfg = parseAccessConfig({
      CF_ACCESS_TEAM: "  My-Team1  ",
      CF_ACCESS_AUD: ` ${AUD} `,
      CF_ACCESS_EMAILS: " Milind@Example.com , other@example.com ",
    });
    expect(cfg).not.toBeNull();
    expect(cfg!.team).toBe("my-team1");
    expect(cfg!.issuer).toBe("https://my-team1.cloudflareaccess.com");
    expect(cfg!.certsUrl.href).toBe("https://my-team1.cloudflareaccess.com/cdn-cgi/access/certs");
    expect(cfg!.aud).toBe(AUD);
    expect(cfg!.emails).toEqual(new Set(["milind@example.com", "other@example.com"]));
  });

  it("fails closed when team or AUD is missing or malformed (SSRF & injection safety)", () => {
    const badTeams = [
      undefined,
      "",
      "   ",
      "-leading",
      "trailing-",
      "has.dot",
      "team.cloudflareaccess.com",
      "https://team.cloudflareaccess.com",
      "team/path",
      "team@evil.com",
      "team:8080",
      "team?x=1",
      "team#frag",
      "team\\evil",
      "team%2fevil",
      "has space",
      "a".repeat(64),
    ];
    for (const CF_ACCESS_TEAM of badTeams) {
      expect(parseAccessConfig({ CF_ACCESS_TEAM, CF_ACCESS_AUD: AUD }), String(CF_ACCESS_TEAM)).toBeNull();
    }
    for (const CF_ACCESS_AUD of [undefined, "", "   ", "aud with space", "aud\nnewline", "aud-é", "a".repeat(257)]) {
      expect(parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD }), String(CF_ACCESS_AUD)).toBeNull();
    }
  });

  it("fails closed when CF_ACCESS_EMAILS is set to empty, whitespace, or commas only", () => {
    expect(parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD })!.emails).toBeUndefined();
    for (const CF_ACCESS_EMAILS of ["", "   ", " \n ", " , , "]) {
      expect(parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD, CF_ACCESS_EMAILS }), JSON.stringify(CF_ACCESS_EMAILS)).toBeNull();
    }
  });
});

describe("hasSuspiciousPath", () => {
  it("flags dot-segments and backslashes that could bypass edge path matching", () => {
    for (const url of [
      "https://twentyquestions.org/api/x/../debug/things",
      "https://twentyquestions.org/api/x/%2e%2e/debug/things",
      "https://twentyquestions.org/api/x/%2E%2E/debug/things",
      "https://twentyquestions.org/api/x/.%2e/debug/things",
      "https://twentyquestions.org/api/./debug/things",
      "https://twentyquestions.org/api\\debug\\things",
      "https://twentyquestions.org/api%5cdebug/things",
      "https://twentyquestions.org/api/debug/..",
    ]) {
      expect(hasSuspiciousPath(url), url).toBe(true);
    }
  });

  it("allows normal routes and dots inside segment names or query strings", () => {
    for (const url of [
      "https://twentyquestions.org/",
      "https://twentyquestions.org/debug",
      "https://twentyquestions.org/api/debug/things",
      "https://twentyquestions.org/api/debug/games?q=..%2Ftest",
      "https://twentyquestions.org/api/stats?title=Dr.%20Strangelove",
      "https://twentyquestions.org/replay/dr.-strangelove",
    ]) {
      expect(hasSuspiciousPath(url), url).toBe(false);
    }
  });
});

describe("Cloudflare Access JWT verification on /api/debug/*", () => {
  const makeVerifier = (env: Partial<AccessEnv> = {}) => {
    const cfg = parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD, ...env })!;
    return createAccessVerifier(cfg, { jwks: createLocalJWKSet(jwksData), now: () => NOW_MS });
  };

  it("allows valid RS256 and ES256 Access JWTs on every /api/debug/* route with Cache-Control: no-store", async () => {
    const verifier = makeVerifier();
    for (const alg of ["RS256", "ES256"] as const) {
      const jwt = await signAccessJwt({}, { alg });
      for (const path of ROUTES) {
        const res = await callDebug(path, verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } });
        expect(res.status, `${alg} ${path}`).toBe(200);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
      }
    }
    const jwt = await signAccessJwt();
    const missing = await callDebug("/api/debug/nope", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
    expect(await missing.json()).toEqual({ error: "not_found" });

    const root = await callDebug("/api/debug", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } });
    expect(root.status).toBe(404);
    expect(root.headers.get("Cache-Control")).toBe("no-store");

    const badMethod = await callDebug("/api/debug/games", verifier, {
      method: "POST",
      headers: { Origin: SITE, [ACCESS_JWT_HEADER]: jwt },
    });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("Cache-Control")).toBe("no-store");

    for (const method of ["HEAD", "OPTIONS"]) {
      const unauth = await callDebug("/api/debug/things", verifier, { method });
      expect(unauth.status, `${method} unauth`).toBe(403);
      expect(unauth.headers.get("Cache-Control")).toBe("no-store");
      const auth = await callDebug("/api/debug/things", verifier, { method, headers: { [ACCESS_JWT_HEADER]: jwt } });
      expect(auth.status, `${method} auth`).toBe(405);
      expect(auth.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("fetches JWKS from https://<team>.cloudflareaccess.com/cdn-cgi/access/certs via createRemoteJWKSet", async () => {
    const requested: string[] = [];
    const mockFetch: FetchImplementation = async (url) => {
      requested.push(url);
      return Response.json(jwksData);
    };
    const cfg = parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD })!;
    const verifier = createAccessVerifier(cfg, { fetch: mockFetch, now: () => NOW_MS });
    const jwt = await signAccessJwt();
    expect((await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } })).status).toBe(200);
    expect((await callDebug("/api/debug/feedback", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } })).status).toBe(200);
    expect(requested).toEqual([`https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`]);
  });

  it("fails closed with 403 when debugAccess is missing (unconfigured env)", async () => {
    const jwt = await signAccessJwt();
    for (const path of ["/api/debug", ...ROUTES]) {
      const res = await callDebug(path, undefined, { headers: { [ACCESS_JWT_HEADER]: jwt } });
      expect(res.status, path).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });

  it("rejects missing header, forged email header, and CF_Authorization cookie without header", async () => {
    const verifier = makeVerifier({ CF_ACCESS_EMAILS: "milind@example.com" });
    const validJwt = await signAccessJwt();

    const cases: Array<[string, HeadersInit]> = [
      ["no headers", {}],
      ["forged email header only", { "Cf-Access-Authenticated-User-Email": "milind@example.com" }],
      ["forged email header with invalid jwt", { "Cf-Access-Authenticated-User-Email": "milind@example.com", [ACCESS_JWT_HEADER]: "not.a.jwt" }],
      ["CF_Authorization cookie only", { Cookie: `CF_Authorization=${validJwt}` }],
      ["oversized header", { [ACCESS_JWT_HEADER]: "a".repeat(20_000) }],
    ];

    for (const [label, headers] of cases) {
      const res = await callDebug("/api/debug/things", verifier, { headers });
      expect(res.status, label).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const text = await res.text();
      expect(text, label).toBe('{"error":"forbidden"}');
      expect(text).not.toContain(TEAM);
      expect(text).not.toContain(AUD);
      expect(text).not.toContain("milind@example.com");
    }
  });

  it("rejects wrong aud, wrong iss, expired, missing exp, future nbf, and invalid signatures", async () => {
    const verifier = makeVerifier();
    const cases: Array<[string, string]> = [
      ["wrong aud", await signAccessJwt({ aud: ["b".repeat(64)] })],
      ["wrong iss team", await signAccessJwt({ iss: "https://other.cloudflareaccess.com" })],
      ["wrong iss scheme", await signAccessJwt({ iss: `http://${TEAM}.cloudflareaccess.com` })],
      ["wrong iss trailing slash", await signAccessJwt({ iss: `${ISSUER}/` })],
      ["expired", await signAccessJwt({ exp: NOW_S - 1 })],
      ["missing exp", await signAccessJwt({}, { omitExp: true })],
      ["future nbf", await signAccessJwt({ nbf: NOW_S + 60 })],
      ["wrong signing key", await signAccessJwt({}, { key: rsaOther.privateKey })],
      ["tampered payload", (() => {
        // Build inline below
        return "";
      })()],
    ];
    // Replace tampered payload entry with an actually tampered signed token
    const good = await signAccessJwt();
    const parts = good.split(".");
    const tampered = `${parts[0]}.${parts[1]!.slice(0, -2)}AA.${parts[2]}`;
    cases[cases.length - 1] = ["tampered payload", tampered];

    for (const [label, token] of cases) {
      const res = await callDebug("/api/debug/games?q=paris", verifier, { headers: { [ACCESS_JWT_HEADER]: token } });
      expect(res.status, label).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });

  it("rejects alg=none and symmetric HS256 tokens", async () => {
    const verifier = makeVerifier();
    const noneToken = new UnsecuredJWT({ iss: ISSUER, aud: [AUD], exp: NOW_S + 3600, email: "milind@example.com" }).encode();
    const hsToken = await new SignJWT({ iss: ISSUER, aud: [AUD], exp: NOW_S + 3600, email: "milind@example.com" })
      .setProtectedHeader({ alg: "HS256", kid: "rsa-1" })
      .sign(new TextEncoder().encode("super-secret-symmetric-key-32-bytes!"));

    for (const [label, token] of [
      ["alg=none", noneToken],
      ["HS256", hsToken],
    ] as const) {
      const res = await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: token } });
      expect(res.status, label).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });

  it("enforces optional CF_ACCESS_EMAILS allowlist case-insensitively and ignores forged email header", async () => {
    const verifier = makeVerifier({ CF_ACCESS_EMAILS: "Milind@Example.com, admin@example.com" });

    const ok = await signAccessJwt({ email: "milind@EXAMPLE.com" });
    expect((await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: ok } })).status).toBe(200);

    // Valid JWT for an unlisted email, even with a forged Cf-Access-Authenticated-User-Email header
    const unlisted = await signAccessJwt({ email: "intruder@example.com" });
    const resUnlisted = await callDebug("/api/debug/things", verifier, {
      headers: {
        [ACCESS_JWT_HEADER]: unlisted,
        "Cf-Access-Authenticated-User-Email": "milind@example.com",
      },
    });
    expect(resUnlisted.status).toBe(403);
    expect(await resUnlisted.json()).toEqual({ error: "forbidden" });

    // Service token with no email claim must be rejected when allowlist is set
    const noEmail = await signAccessJwt({ email: undefined });
    const resNoEmail = await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: noEmail } });
    expect(resNoEmail.status).toBe(403);
  });

  it("backs off JWKS fetches after a failure and recovers after cooldown", async () => {
    let clock = NOW_MS;
    let fetches = 0;
    let healthy = false;
    const flakyFetch: FetchImplementation = async () => {
      fetches++;
      return healthy ? Response.json(jwksData) : new Response("down", { status: 503 });
    };
    const cfg = parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD })!;
    const verifier = createAccessVerifier(cfg, { fetch: flakyFetch, now: () => clock });
    const jwt = await signAccessJwt();

    for (let i = 0; i < 5; i++) {
      const res = await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } });
      expect(res.status).toBe(403);
    }
    expect(fetches).toBe(1);

    // After cooldown expires and JWKS recovers, verification succeeds.
    healthy = true;
    clock += JWKS_FAIL_COOLDOWN_MS + 1;
    const recovered = await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } });
    expect(recovered.status).toBe(200);
    expect(fetches).toBe(2);
  });

  it("fails closed with 403 (never 500) when JWKS endpoint fails or redirects", async () => {
    const jwt = await signAccessJwt();
    for (const fetchImpl of [
      (async () => new Response("error", { status: 500 })) as FetchImplementation,
      (async () => new Response(null, { status: 302, headers: { Location: "https://evil.example/jwks" } })) as FetchImplementation,
      (async () => {
        throw new Error("network down");
      }) as FetchImplementation,
    ]) {
      const cfg = parseAccessConfig({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD })!;
      const verifier = createAccessVerifier(cfg, { fetch: fetchImpl, now: () => NOW_MS });
      const res = await callDebug("/api/debug/things", verifier, { headers: { [ACCESS_JWT_HEADER]: jwt } });
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });
});

describe("resolveDebugAccess", () => {
  it("fails closed in production and preview even if DEV_UPSTREAM or CF-Ray is present", () => {
    const prodReq = new Request("https://twentyquestions.org/api/debug/things");
    const previewReq = new Request("https://abc-twenty-questions.user.workers.dev/api/debug/things");
    const localWithRay = new Request("http://localhost:5306/api/debug/things", { headers: { "CF-Ray": "8a1b2c3d-SJC" } });
    const localReq = new Request("http://localhost:5306/api/debug/things");

    expect(resolveDebugAccess({}, prodReq)).toBeUndefined();
    expect(resolveDebugAccess({}, previewReq)).toBeUndefined();
    expect(resolveDebugAccess({}, localReq)).toBeUndefined();
    expect(resolveDebugAccess({ DEV_UPSTREAM: "http://localhost:5399" }, prodReq)).toBeUndefined();
    expect(resolveDebugAccess({ DEV_UPSTREAM: "http://localhost:5399" }, previewReq)).toBeUndefined();
    expect(resolveDebugAccess({ DEV_UPSTREAM: "http://localhost:5399" }, localWithRay)).toBeUndefined();
    expect(resolveDebugAccess({ DEV_UPSTREAM: "https://evil.example" }, localReq)).toBeUndefined();
    // If any CF_ACCESS_* var is present (even invalid/empty), never bypass locally
    expect(resolveDebugAccess({ DEV_UPSTREAM: "http://localhost:5399", CF_ACCESS_TEAM: "bad/team" }, localReq)).toBeUndefined();
    expect(resolveDebugAccess({ DEV_UPSTREAM: "http://localhost:5399", CF_ACCESS_TEAM: "" }, localReq)).toBeUndefined();
  });

  it("allows local dev only when DEV_UPSTREAM is local, request is local, no CF-Ray, and no Access vars", async () => {
    const localReq = new Request("http://localhost:5306/api/debug/things");
    const v = resolveDebugAccess({ DEV_UPSTREAM: "http://localhost:5399" }, localReq);
    expect(v).toBeDefined();
    expect(await v!.verify(localReq)).toBe(true);
  });

  it("caches the verifier per config and invalidates when config changes", () => {
    const cache: { current: AccessCache | undefined } = { current: undefined };
    const req = new Request("https://twentyquestions.org/api/debug/things");
    const v1 = resolveDebugAccess({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD }, req, cache);
    const v2 = resolveDebugAccess({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: AUD }, req, cache);
    const v3 = resolveDebugAccess({ CF_ACCESS_TEAM: TEAM, CF_ACCESS_AUD: "b".repeat(64) }, req, cache);
    expect(v1).toBeDefined();
    expect(v2).toBe(v1);
    expect(v3).toBeDefined();
    expect(v3).not.toBe(v1);
  });
});
