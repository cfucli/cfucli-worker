import { json } from "./util";
import { type DirectoryDO, randomId, sha256, b64url } from "./directory";

/**
 * Google Drive access for the file route (contract: 000B04 "Drive access"). The scope is drive.file
 * only: cfucli sees just the files it creates. The consent runs like sign-in, on the same callback,
 * but the result is a refresh token SEALED to a throwaway public key the client sent: the row the
 * Worker keeps while the person is in the browser holds only a box the client can open, and it is
 * deleted when the client collects it. Refreshing an access token passes through; nothing is kept.
 */

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const INFO = new TextEncoder().encode("cfucli drive token v1");

export async function driveRoute(d: DirectoryDO, request: Request, path: string): Promise<Response> {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const m = await d.machineFor(request);
  if (!m) return json({ error: "not signed in, or this machine was signed out - run: cfucli login" }, 401);
  switch (path) {
    case "/v1/drive/start": return start(d, request, m);
    case "/v1/drive/token": return token(d, request);
  }
  return json({ error: "not found" }, 404);
}

async function start(d: DirectoryDO, request: Request, m: Record<string, SqlStorageValue>): Promise<Response> {
  if (!d.vars.GOOGLE_CLIENT_ID && d.vars.DEV_AUTH !== "1") return json({ error: "this rendezvous has no Google sign-in configured" }, 503);
  const a = (await request.json().catch(() => ({}))) as { publicKey?: string };
  const publicKey = String(a.publicKey ?? "");
  try {
    await importPublic(publicKey);
  } catch {
    return json({ error: "publicKey must be a P-256 public key (SPKI, base64url)" }, 400);
  }
  const user = d.one("SELECT email FROM users WHERE id = ?", m.user_id);
  const nonce = randomId(16);
  const secret = randomId(24);
  d.sql.exec("INSERT INTO auth (nonce, secret_hash, email_hint, machine, created, state, kind, pubkey) VALUES (?, ?, ?, ?, ?, 'pending', 'drive', ?)",
    nonce, await sha256(secret), (user?.email as string) ?? null, m.name, Date.now(), publicKey);
  return json({ nonce, secret, url: `${new URL(request.url).origin}/v1/auth/go?n=${nonce}`, pollMs: 2000 });
}

async function token(d: DirectoryDO, request: Request): Promise<Response> {
  const a = (await request.json().catch(() => ({}))) as { refreshToken?: string };
  const refresh = String(a.refreshToken ?? "");
  if (!refresh) return json({ error: "no refreshToken" }, 400);
  if (d.vars.DEV_AUTH === "1" && refresh.startsWith("dev-refresh-")) return json({ accessToken: "dev-access", expiresIn: 3600 });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: d.vars.GOOGLE_CLIENT_ID ?? "",
      client_secret: d.vars.GOOGLE_CLIENT_SECRET ?? "",
      refresh_token: refresh,
      grant_type: "refresh_token",
    }),
  });
  const t = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!r.ok || !t.access_token) {
    return json({ error: t.error === "invalid_grant" ? "Drive access was revoked or expired - run: cfucli drive connect" : (t.error ?? `Google answered ${r.status}`) }, 403);
  }
  return json({ accessToken: t.access_token, expiresIn: t.expires_in ?? 3600 });
}

/** The Google consent link for a pending Drive row. */
export function driveConsent(p: Record<string, SqlStorageValue>, clientId: string, origin: string): URLSearchParams {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${origin}/v1/auth/callback`,
    response_type: "code",
    scope: DRIVE_SCOPE,
    include_granted_scopes: "true",
    access_type: "offline",
    prompt: "consent",
    state: p.nonce as string,
  });
  if (p.email_hint) q.set("login_hint", p.email_hint as string);
  return q;
}

/** What the callback stores for a Drive row: the refresh token, sealed to the client's key. */
export async function driveResult(p: Record<string, SqlStorageValue>, refreshToken: string, scope: string): Promise<string> {
  return JSON.stringify({ sealed: await seal(p.pubkey as string, JSON.stringify({ refreshToken, scope })) });
}

export function devRefreshToken(): string {
  return `dev-refresh-${randomId(12)}`;
}

async function importPublic(b64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", unb64url(b64), { name: "ECDH", namedCurve: "P-256" }, false, []);
}

async function seal(publicKey: string, plain: string) {
  const pub = await importPublic(publicKey);
  const eph = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: pub } as unknown as SubtleCryptoDeriveKeyAlgorithm, eph.privateKey, 256);
  const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: INFO }, hk,
    { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain));
  const epk = (await crypto.subtle.exportKey("spki", eph.publicKey)) as ArrayBuffer;
  return { epk: b64url(new Uint8Array(epk)), iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

function unb64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
