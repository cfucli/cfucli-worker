import { json } from "./util";
import { type DirectoryDO, randomId, sha256 } from "./directory";
import { DRIVE_SCOPE, devRefreshToken, driveConsent, driveResult } from "./drive";

/**
 * Sign-in with Google, for a terminal program. The client starts it, the person finishes it in a
 * browser, and the client collects the result by polling with a secret that never appears in a URL.
 * No local port is opened on the person's machine, and a machine with no browser prints the link
 * to open on a phone. Scopes are `openid email` and nothing else.
 *
 * The page before Google says on whose machine the sign-in will land, because the one way to abuse
 * this flow is to send someone a link you started yourself and collect their account.
 */

const PENDING_TTL_MS = 10 * 60_000;

export async function authRoute(d: DirectoryDO, request: Request, path: string): Promise<Response> {
  d.sql.exec("DELETE FROM auth WHERE created < ?", Date.now() - PENDING_TTL_MS);
  const url = new URL(request.url);
  switch (path) {
    case "/v1/auth/start": return start(d, request);
    case "/v1/auth/go": return go(d, url);
    case "/v1/auth/callback": return callback(d, url);
    case "/v1/auth/poll": return poll(d, request);
    case "/v1/auth/dev": return dev(d, url);
  }
  return json({ error: "not found" }, 404);
}

async function start(d: DirectoryDO, request: Request): Promise<Response> {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  if (!d.vars.GOOGLE_CLIENT_ID && d.vars.DEV_AUTH !== "1") return json({ error: "this rendezvous has no Google sign-in configured" }, 503);
  const a = (await request.json().catch(() => ({}))) as { email?: string; machine?: string };
  const machine = String(a.machine ?? "").trim().slice(0, 64) || "unnamed";
  const email = String(a.email ?? "").trim().toLowerCase().slice(0, 254) || null;
  const nonce = randomId(16);
  const secret = randomId(24);
  d.sql.exec("INSERT INTO auth (nonce, secret_hash, email_hint, machine, created, state) VALUES (?, ?, ?, ?, ?, 'pending')",
    nonce, await sha256(secret), email, machine, Date.now());
  const origin = new URL(request.url).origin;
  return json({ nonce, secret, url: `${origin}/v1/auth/go?n=${nonce}`, pollMs: 2000 });
}

function go(d: DirectoryDO, url: URL): Response {
  const p = d.one("SELECT * FROM auth WHERE nonce = ? AND state = 'pending'", url.searchParams.get("n") ?? "");
  if (!p) return page("This sign-in link has expired", "<p>Start again from cfucli: <code>cfucli login</code></p>", 410);
  if (p.kind === "drive") {
    const dq = driveConsent(p, d.vars.GOOGLE_CLIENT_ID ?? "", url.origin);
    return page("Connect Google Drive to cfucli",
      `<p>This lets cfucli on the computer named <b>${esc(p.machine as string)}</b> send large files through your Google Drive.</p>
       <p>cfucli can see only the files it creates itself. Each one is encrypted before it is uploaded and deleted once the other computer has it.</p>
       <p>Only continue if you started this yourself, on your own computer, just now.</p>
       <p><a class="btn" href="https://accounts.google.com/o/oauth2/v2/auth?${dq}">Continue with Google</a></p>`);
  }
  const q = new URLSearchParams({
    client_id: d.vars.GOOGLE_CLIENT_ID ?? "",
    redirect_uri: `${url.origin}/v1/auth/callback`,
    response_type: "code",
    scope: "openid email profile",
    state: p.nonce as string,
    prompt: "select_account",
  });
  if (p.email_hint) q.set("login_hint", p.email_hint as string);
  const started = new Date(p.created as number).toISOString().slice(11, 16);
  return page("Sign in to cfucli",
    `<p>This signs in cfucli on the computer named <b>${esc(p.machine as string)}</b> (started ${started} UTC).</p>
     <p>Only continue if you started this yourself, on your own computer, just now. The people who make cfucli will never ask you to do this for them.</p>
     <p><a class="btn" href="https://accounts.google.com/o/oauth2/v2/auth?${q}">Continue with Google</a></p>
     <p class="small">cfucli receives your email address and the web address of your profile picture, and nothing else from Google.</p>`);
}

async function callback(d: DirectoryDO, url: URL): Promise<Response> {
  const p = d.one("SELECT * FROM auth WHERE nonce = ? AND state = 'pending'", url.searchParams.get("state") ?? "");
  if (!p) return page("This sign-in link has expired", "<p>Start again from cfucli: <code>cfucli login</code></p>", 410);
  const code = url.searchParams.get("code");
  if (!code) return refuse(d, p.nonce as string, url.searchParams.get("error") ?? "Google did not sign you in");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: d.vars.GOOGLE_CLIENT_ID ?? "",
      client_secret: d.vars.GOOGLE_CLIENT_SECRET ?? "",
      code,
      grant_type: "authorization_code",
      redirect_uri: `${url.origin}/v1/auth/callback`,
    }),
  });
  const tok = (await r.json().catch(() => ({}))) as { id_token?: string; error?: string; refresh_token?: string; scope?: string };
  if (p.kind === "drive") {
    if (!r.ok || !tok.refresh_token) return refuse(d, p.nonce as string, tok.error ?? "Google returned no Drive access");
    if (!(tok.scope ?? "").split(" ").includes(DRIVE_SCOPE)) return refuse(d, p.nonce as string, "Drive access was not granted (the box was left unticked)");
    d.sql.exec("UPDATE auth SET state = 'done', result = ? WHERE nonce = ?", await driveResult(p, tok.refresh_token, DRIVE_SCOPE), p.nonce);
    return page("Google Drive connected", `<p>cfucli on <b>${esc(p.machine as string)}</b> can now send large files through your Drive.</p><p>You can close this tab.</p>`);
  }
  // Read without a signature check: this token came straight from Google's token endpoint on our own
  // TLS connection, in answer to a request carrying our client secret. A token handed to us by a
  // caller would need checking against Google's keys first; never reuse this for one.
  const claims = r.ok ? decodeJwt(tok.id_token) : null;
  if (!claims?.sub || !claims.email) return refuse(d, p.nonce as string, tok.error ?? "Google returned no account");
  if (claims.email_verified === false) return refuse(d, p.nonce as string, "that Google account's email is not verified");
  const result = await finish(d, p, claims.sub, claims.email.toLowerCase(), claims.picture ?? null);
  return page("Signed in", `<p>cfucli on <b>${esc(p.machine as string)}</b> is signed in as <b>${esc(result.email)}</b>.</p><p>You can close this tab.</p>`);
}

/** Local testing only: completes a pending sign-in without Google when the Worker runs with DEV_AUTH=1. */
async function dev(d: DirectoryDO, url: URL): Promise<Response> {
  if (d.vars.DEV_AUTH !== "1") return json({ error: "not found" }, 404);
  const p = d.one("SELECT * FROM auth WHERE nonce = ? AND state = 'pending'", url.searchParams.get("n") ?? "");
  if (p?.kind === "drive") {
    d.sql.exec("UPDATE auth SET state = 'done', result = ? WHERE nonce = ?", await driveResult(p, devRefreshToken(), DRIVE_SCOPE), p.nonce);
    return json({ ok: true });
  }
  const email = (url.searchParams.get("email") ?? "").toLowerCase();
  if (!p || !email) return json({ error: "no pending sign-in, or no email" }, 400);
  return json(await finish(d, p, `dev:${email}`, email, null));
}

async function finish(d: DirectoryDO, p: Record<string, SqlStorageValue>, sub: string, email: string, picture: string | null) {
  const now = Date.now();
  let user = d.one("SELECT id FROM users WHERE sub = ?", sub);
  // Only an https Google picture address is kept; it is shown to the person themselves and to their groups.
  const pic = picture && /^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(picture) ? picture.slice(0, 500) : null;
  if (user) d.sql.exec("UPDATE users SET email = ?, last_signin = ?, picture = ? WHERE id = ?", email, now, pic, user.id);
  else {
    user = { id: randomId() };
    d.sql.exec("INSERT INTO users (id, sub, email, created, last_signin, picture) VALUES (?, ?, ?, ?, ?, ?)", user.id, sub, email, now, now, pic);
  }
  const token = randomId(32);
  const machineId = randomId();
  d.sql.exec("INSERT INTO machines (id, user_id, name, token_hash, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)",
    machineId, user.id, p.machine, await sha256(token), now, now);
  const result = { token, userId: user.id as string, email, machineId, machine: p.machine as string, picture: pic };
  d.sql.exec("UPDATE auth SET state = 'done', result = ? WHERE nonce = ?", JSON.stringify(result), p.nonce);
  return result;
}

function refuse(d: DirectoryDO, nonce: string, why: string): Response {
  d.sql.exec("UPDATE auth SET state = 'refused', result = ? WHERE nonce = ?", JSON.stringify({ error: why }), nonce);
  return page("Not signed in", `<p>${esc(why)}</p><p>Start again from cfucli: <code>cfucli login</code></p>`, 403);
}

async function poll(d: DirectoryDO, request: Request): Promise<Response> {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const a = (await request.json().catch(() => ({}))) as { nonce?: string; secret?: string };
  const p = d.one("SELECT * FROM auth WHERE nonce = ?", String(a.nonce ?? ""));
  if (!p || p.secret_hash !== (await sha256(String(a.secret ?? "")))) {
    return json({ error: "this sign-in has expired - start again with: cfucli login" }, 410);
  }
  if (p.state === "pending") return json({ pending: true }, 202);
  d.sql.exec("DELETE FROM auth WHERE nonce = ?", p.nonce);
  const result = JSON.parse(p.result as string);
  return json(result, p.state === "done" ? 200 : 403);
}

function decodeJwt(t?: string): { sub?: string; email?: string; email_verified?: boolean; picture?: string } | null {
  const part = t?.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string, status = 200): Response {
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} - cfucli</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}
h1{font-size:1.4rem}.btn{display:inline-block;background:#1a73e8;color:#fff;padding:.6rem 1.1rem;border-radius:6px;text-decoration:none}
.small{color:#666;font-size:.85rem}code{background:#f2f2f2;padding:0 .3rem}</style></head>
<body><h1>${esc(title)}</h1>${body}<p class="small"><a href="https://cfucli.github.io/privacy">Privacy</a></p></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } });
}
