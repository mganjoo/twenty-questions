import { createRemoteJWKSet, customFetch, jwtVerify, type FetchImplementation, type JWTVerifyGetKey } from "jose";
import { devUpstream, isLocal } from "../server/deps";

// Cloudflare Access JWT verification for /api/debug/*.
// Verifies the Cf-Access-Jwt-Assertion request header against the team's JWKS
// endpoint with pinned asymmetric algorithms, strict issuer/audience checks,
// temporal validation, and an optional email allowlist. Fails closed.

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";

// Single DNS label only: prevents CF_ACCESS_TEAM from injecting hosts, paths, ports, or userinfo.
const TEAM_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Non-empty printable ASCII (0x21-0x7e), no whitespace or control characters.
const AUD_VALUE = /^[\x21-\x7e]{1,256}$/;
// Reject oversized headers before JWT parsing.
const MAX_JWT_CHARS = 16_384;
// Asymmetric algorithms only: never "none" or symmetric HS*.
const ALLOWED_ALGS = ["RS256", "ES256"] as const;
// Back-off after a failed JWKS fetch so an outage doesn't trigger a 5s subrequest on every probe.
export const JWKS_FAIL_COOLDOWN_MS = 30_000;

export interface AccessEnv {
  CF_ACCESS_TEAM?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_EMAILS?: string;
  DEV_UPSTREAM?: string;
}

export interface AccessConfig {
  team: string;
  issuer: string;
  certsUrl: URL;
  aud: string;
  // Undefined when CF_ACCESS_EMAILS is unset; non-empty Set when configured.
  emails?: ReadonlySet<string>;
}

export interface AccessVerifier {
  verify(req: Request): Promise<boolean>;
}

export interface AccessVerifierOptions {
  // Injectable key resolver (e.g. createLocalJWKSet) for unit tests.
  jwks?: JWTVerifyGetKey;
  // Injectable fetch for testing createRemoteJWKSet URL construction and caching.
  fetch?: FetchImplementation;
  now?: () => number;
}

// Reject raw request paths containing dot-segments or backslashes before WHATWG URL
// normalization can collapse them into a protected route (e.g. /api/x/../debug/things).
export function hasSuspiciousPath(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  const pathStart = schemeEnd >= 0 ? rawUrl.indexOf("/", schemeEnd + 3) : 0;
  if (pathStart < 0) return false;
  const queryOrHash = rawUrl.slice(pathStart).search(/[?#]/);
  const rawPath = queryOrHash >= 0 ? rawUrl.slice(pathStart, pathStart + queryOrHash) : rawUrl.slice(pathStart);
  if (rawPath.includes("\\") || /%5c/i.test(rawPath)) return true;
  return /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath);
}

export function parseAccessConfig(env: AccessEnv): AccessConfig | null {
  const team = env.CF_ACCESS_TEAM?.trim().toLowerCase();
  const aud = env.CF_ACCESS_AUD?.trim();
  if (!team || !TEAM_SLUG.test(team)) return null;
  if (!aud || !AUD_VALUE.test(aud)) return null;

  const issuer = `https://${team}.cloudflareaccess.com`;
  const certsUrl = new URL(`${issuer}/cdn-cgi/access/certs`);
  if (certsUrl.origin !== issuer || certsUrl.pathname !== "/cdn-cgi/access/certs") return null;

  let emails: Set<string> | undefined;
  if (env.CF_ACCESS_EMAILS !== undefined) {
    emails = new Set(
      env.CF_ACCESS_EMAILS.split(",")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    );
    // If CF_ACCESS_EMAILS is explicitly set (even to whitespace or commas), fail closed when empty.
    if (emails.size === 0) return null;
  }
  return { team, issuer, certsUrl, aud, emails };
}

export function createAccessVerifier(config: AccessConfig, opts: AccessVerifierOptions = {}): AccessVerifier {
  const now = opts.now ?? Date.now;
  let jwks: JWTVerifyGetKey;
  if (opts.jwks) {
    jwks = opts.jwks;
  } else {
    const baseFetch: FetchImplementation = opts.fetch ?? ((url, init) => fetch(url, init));
    let failUntil = 0;
    const guardedFetch: FetchImplementation = async (url, init) => {
      if (now() < failUntil) throw new Error("jwks_cooldown");
      try {
        const res = await baseFetch(url, init);
        if (res.status !== 200) failUntil = now() + JWKS_FAIL_COOLDOWN_MS;
        return res;
      } catch (err) {
        failUntil = now() + JWKS_FAIL_COOLDOWN_MS;
        throw err;
      }
    };
    jwks = createRemoteJWKSet(config.certsUrl, { [customFetch]: guardedFetch });
  }

  return {
    async verify(req: Request): Promise<boolean> {
      const raw = req.headers.get(ACCESS_JWT_HEADER);
      if (!raw) return false;
      const token = raw.trim();
      if (!token || token.length > MAX_JWT_CHARS || /\s/.test(token)) return false;
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer: config.issuer,
          audience: config.aud,
          algorithms: [...ALLOWED_ALGS],
          requiredClaims: ["exp"],
          currentDate: new Date(now()),
        });
        if (config.emails) {
          const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
          if (!email || !config.emails.has(email)) return false;
        }
        return true;
      } catch {
        return false;
      }
    },
  };
}

export interface AccessCache {
  id: string;
  verifier: AccessVerifier | undefined;
}

const LOCAL_DEV_ALLOW: AccessVerifier = { verify: async () => true };

// Resolves the verifier for a Worker request, caching the JWKS verifier across
// requests for the same config. Fails closed (undefined) whenever Access vars are
// missing or invalid, except when running locally against a local DEV_UPSTREAM
// with no Access vars set and no Cloudflare edge CF-Ray header.
export function resolveDebugAccess(
  env: AccessEnv,
  req: Request,
  cache?: { current: AccessCache | undefined },
  opts?: AccessVerifierOptions,
): AccessVerifier | undefined {
  const hasAnyAccessVar =
    env.CF_ACCESS_TEAM !== undefined ||
    env.CF_ACCESS_AUD !== undefined ||
    env.CF_ACCESS_EMAILS !== undefined;
  if (!hasAnyAccessVar) {
    if (devUpstream(env) && isLocal(req.url) && !req.headers.has("CF-Ray")) {
      return LOCAL_DEV_ALLOW;
    }
    return undefined;
  }
  const id = `${env.CF_ACCESS_TEAM ?? ""}\0${env.CF_ACCESS_AUD ?? ""}\0${env.CF_ACCESS_EMAILS ?? ""}`;
  if (cache?.current?.id === id) return cache.current.verifier;
  const cfg = parseAccessConfig(env);
  const verifier = cfg ? createAccessVerifier(cfg, opts) : undefined;
  if (cache) cache.current = { id, verifier };
  return verifier;
}
