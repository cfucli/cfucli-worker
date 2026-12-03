// Proves the "Drive access" contract (cfucli prp/000B04-phase2-protocol.md) against a running
// `wrangler dev --var DEV_AUTH:1` on 127.0.0.1:8787.  Run:  bun test test/drive.test.ts
import { expect, test } from "bun:test";

const BASE = process.env.RELAY_URL ?? "http://127.0.0.1:8787";
const INFO = new TextEncoder().encode("cfucli drive token v1");
const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");
const post = (path: string, body: unknown, token?: string) => fetch(`${BASE}${path}`, {
  method: "POST", body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {},
});

async function signedIn(): Promise<string> {
  const start = await (await post("/v1/auth/start", { email: "drive-test@example.com", machine: "drive-test" })).json() as any;
  await fetch(`${BASE}/v1/auth/dev?n=${start.nonce}&email=drive-test@example.com`);
  return ((await (await post("/v1/auth/poll", start)).json()) as any).token;
}

async function open(pair: CryptoKeyPair, sealed: { epk: string; iv: string; ct: string }) {
  const epk = await crypto.subtle.importKey("spki", Buffer.from(sealed.epk, "base64url"), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: epk } as any, pair.privateKey, 256);
  const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: INFO }, hk,
    { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(sealed.iv, "base64url") }, key, Buffer.from(sealed.ct, "base64url"));
  return JSON.parse(new TextDecoder().decode(plain));
}

test("drive consent: sealed refresh token, handed out once, then a token refresh", async () => {
  expect((await post("/v1/drive/start", { publicKey: "x" })).status).toBe(401);
  const token = await signedIn();
  expect((await post("/v1/drive/start", { publicKey: "not a key" }, token)).status).toBe(400);

  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const publicKey = b64(await crypto.subtle.exportKey("spki", pair.publicKey) as ArrayBuffer);
  const start = await (await post("/v1/drive/start", { publicKey }, token)).json() as any;
  expect(start.url).toContain("/v1/auth/go?n=");

  const page = await (await fetch(start.url)).text();
  expect(page).toContain("Connect Google Drive");
  expect(page).toContain("drive.file");
  expect(page).toContain("access_type=offline");
  expect(page).toContain("include_granted_scopes=true");
  expect(page).toContain("login_hint=drive-test%40example.com");

  expect((await post("/v1/auth/poll", start)).status).toBe(202);
  expect((await fetch(`${BASE}/v1/auth/dev?n=${start.nonce}`)).status).toBe(200);
  const done = await (await post("/v1/auth/poll", start)).json() as any;
  expect(JSON.stringify(done)).not.toContain("dev-refresh-");
  const inner = await open(pair, done.sealed);
  expect(inner.refreshToken).toStartWith("dev-refresh-");
  expect(inner.scope).toBe("https://www.googleapis.com/auth/drive.file");
  expect((await post("/v1/auth/poll", start)).status).toBe(410);

  expect((await post("/v1/drive/token", { refreshToken: inner.refreshToken })).status).toBe(401);
  const t = await (await post("/v1/drive/token", { refreshToken: inner.refreshToken }, token)).json() as any;
  expect(t.accessToken).toBe("dev-access");
  expect(t.expiresIn).toBe(3600);
});
