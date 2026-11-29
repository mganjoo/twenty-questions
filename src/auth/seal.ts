import { EncryptJWT, jwtDecrypt, type JWTPayload } from "jose";

// Seals small payloads into cookie values: a JWE (`dir` + A256GCM), so the
// contents are encrypted and any change is detected. The AES key is derived
// from a Worker secret. Rotation: seal with the current secret, accept the
// current and the previous one. Each token names the secret it was sealed
// with (`kid`), so a token from a retired secret is rejected outright.

const MIN_SECRET = 32;

interface Secret {
  kid: string;
  key: Uint8Array;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function derive(secret: string): Promise<Secret> {
  if (secret.length < MIN_SECRET) throw new Error(`session secret must be at least ${MIN_SECRET} characters`);
  const raw = new TextEncoder().encode(secret);
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("twenty-questions cookie v1") },
    base,
    256,
  );
  const kid = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`kid:${secret}`))).slice(0, 12);
  return { kid, key: new Uint8Array(bits) };
}

export class Sealer {
  private constructor(private readonly secrets: Secret[]) {}

  static async from(current: string, previous?: string): Promise<Sealer> {
    const secrets = [await derive(current)];
    if (previous) secrets.push(await derive(previous));
    return new Sealer(secrets);
  }

  // `aud` says what the token is for, so one cookie's value can't stand in for another's.
  async seal(claims: JWTPayload, aud: string, expiresAt: number, now = Date.now()): Promise<string> {
    const { kid, key } = this.secrets[0]!;
    return new EncryptJWT(claims)
      .setProtectedHeader({ alg: "dir", enc: "A256GCM", kid })
      .setAudience(aud)
      .setIssuedAt(Math.floor(now / 1000))
      .setExpirationTime(Math.floor(expiresAt / 1000))
      .encrypt(key);
  }

  // The claims, or null if the token is malformed, tampered with, expired, for
  // another audience or sealed with a secret we no longer hold.
  async unseal<T extends JWTPayload>(token: string, aud: string, now = Date.now()): Promise<T | null> {
    try {
      const { payload } = await jwtDecrypt(
        token,
        (header) => {
          const s = this.secrets.find((x) => x.kid === header.kid);
          if (!s) throw new Error("unknown kid");
          return s.key;
        },
        { audience: aud, keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"], requiredClaims: ["exp"], currentDate: new Date(now) },
      );
      return payload as T;
    } catch {
      return null;
    }
  }
}
