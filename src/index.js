/**
 * cfucli-relay - the rendezvous, and the gate in front of it.
 *
 * Two jobs, deliberately kept apart:
 *
 *   1. A rendezvous. Two peers open a WebSocket to the same session id, land in the same Durable
 *      Object, and it copies bytes from one to the other. That is the whole of it.
 *
 *   2. A gate. Google device flow establishes who a person is, and a registry decides whether
 *      that person may use the shared rendezvous today.
 *
 * WHAT THIS SERVER CAN SEE. Nothing that matters. The client encrypts every frame end to end -
 * X25519 to agree a per-session key, AES-256-GCM over the frames - before anything reaches here,
 * so what crosses this Worker is ciphertext it holds no key for. It is a pipe with an address on
 * it. Nothing is written to storage, nothing is logged, and there is no endpoint that can read
 * back a frame, because no frame is ever kept. That property is the reason this can run on a free
 * plan at all: no traffic to store means no storage to pay for.
 *
 * Keep it that way. Any change that makes this Worker retain, inspect or index frame content
 * turns a pipe into a database of other people's terminals.
 */

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // Liveness. Deliberately says nothing about who is connected or how many sessions exist.
    if (path === "/health") return json({ ok: true, service: "cfucli-relay" });

    // ---- the rendezvous -------------------------------------------------------------------
    // /v1/relay/<sessionId>?role=host|viewer   (WebSocket upgrade)
    const relay = path.match(/^\/v1\/relay\/([A-Za-z0-9_-]{6,64})$/);
    if (relay) {
      if (request.headers.get("upgrade") !== "websocket") {
        return json({ error: "expected a websocket upgrade" }, 426);
      }
      const id = env.RELAY.idFromName(relay[1]);
      return env.RELAY.get(id).fetch(request);
    }

    // ---- the gate -------------------------------------------------------------------------
    if (path.startsWith("/v1/device/") || path.startsWith("/v1/admin/")) {
      const id = env.REGISTRY.idFromName("singleton");
      return env.REGISTRY.get(id).fetch(request);
    }

    return json({ error: "not found" }, 404);
  },
};

/**
 * One instance per session id. Holds at most two sockets and copies between them.
 *
 * Uses the hibernation API (acceptWebSocket, not addEventListener) so that a session which is
 * connected but idle - which is most of any real session, since people think between commands -
 * costs no billed duration. With plain addEventListener the object stays resident and a handful
 * of quiet sessions would eat the daily compute allowance on their own.
 */
export class RelayDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const role = new URL(request.url).searchParams.get("role") === "viewer" ? "viewer" : "host";

    // One socket per role. A second host is a bug or an intruder; either way, refuse rather than
    // silently replacing the first, which would look to the original like a dropped connection.
    const taken = this.ctx.getWebSockets().some((ws) => this.role(ws) === role);
    if (taken) return json({ error: `a ${role} is already attached to this session` }, 409);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // The tag is how the role survives hibernation - instance fields do not.
    this.ctx.acceptWebSocket(server, [role]);

    return new Response(null, { status: 101, webSocket: client });
  }

  role(ws) {
    return this.ctx.getTags(ws)[0];
  }

  // Copy to everyone who is not the sender. With at most two sockets that is "the other one".
  // message is passed straight through: not parsed, not inspected, not stored.
  webSocketMessage(ws, message) {
    const from = this.role(ws);
    for (const peer of this.ctx.getWebSockets()) {
      if (this.role(peer) !== from) {
        try {
          peer.send(message);
        } catch {
          // A peer that has gone away is not this session's problem; its own close handler runs.
        }
      }
    }
  }

  // When one end goes, tell the other rather than leaving it waiting on a socket nobody is
  // holding. 1001 is "going away", which is what actually happened.
  webSocketClose(ws, code, reason) {
    const from = this.role(ws);
    for (const peer of this.ctx.getWebSockets()) {
      if (this.role(peer) !== from) {
        try {
          peer.close(1001, "peer disconnected");
        } catch {
          /* already gone */
        }
      }
    }
  }

  webSocketError(ws) {
    this.webSocketClose(ws, 1011, "peer error");
  }
}

/**
 * Who may use the shared rendezvous. One instance, addressed by the name "singleton".
 *
 * Two checks that are kept separate on purpose, because they mean different things to the person
 * being turned away and deserve different messages:
 *
 *   the daily cap  - "the shared pool is full today, try tomorrow or use your own rendezvous"
 *   revocation     - "you specifically are cut off, please pay or use your own rendezvous"
 */
export class RegistryDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        sub        TEXT PRIMARY KEY,
        email      TEXT NOT NULL,
        state      TEXT NOT NULL DEFAULT 'approved',   -- approved | revoked
        note       TEXT,
        first_seen INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage (
        day   TEXT PRIMARY KEY,
        count INTEGER NOT NULL
      );
    `);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === "/v1/device/start") return this.deviceStart();
    if (p === "/v1/device/poll") return this.devicePoll(request);
    if (p.startsWith("/v1/admin/")) return this.admin(request, p);
    return json({ error: "not found" }, 404);
  }

  // Step one of the Google device flow. The client shows the user the code and the URL; the user
  // approves on their own phone or laptop. No redirect URI is involved, which is the whole reason
  // this flow exists - a terminal has no browser to redirect back into.
  async deviceStart() {
    if (!this.env.GOOGLE_CLIENT_ID) {
      return json({ error: "this relay has no Google client configured" }, 503);
    }
    const r = await fetch("https://oauth2.googleapis.com/device/code", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.env.GOOGLE_CLIENT_ID,
        scope: "openid email",
      }),
    });
    return json(await r.json(), r.ok ? 200 : 502);
  }

  // Step two. The client polls with the device_code until the user has approved. On success we
  // learn a stable Google subject id, and decide whether that person may use the shared pool.
  async devicePoll(request) {
    const { device_code } = await request.json().catch(() => ({}));
    if (!device_code) return json({ error: "device_code is required" }, 400);

    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.env.GOOGLE_CLIENT_ID,
        client_secret: this.env.GOOGLE_CLIENT_SECRET,
        device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    const tok = await r.json();

    // authorization_pending and slow_down are the normal path, not errors. Pass them through so
    // the client can keep polling at the interval Google asked for.
    if (!r.ok) return json(tok, r.status);

    const claims = decodeIdToken(tok.id_token);
    if (!claims?.sub) return json({ error: "no subject in id_token" }, 502);

    const now = Date.now();
    const row = this.sql.exec("SELECT * FROM users WHERE sub = ?", claims.sub).toArray()[0];

    if (row?.state === "revoked") {
      return json(
        {
          error: "revoked",
          message:
            row.note ||
            "This account no longer has access to the shared rendezvous. You can still use cfucli with your own Upstash credentials - see: cfucli relay set",
        },
        403
      );
    }

    const day = new Date(now).toISOString().slice(0, 10);
    const used = this.sql.exec("SELECT count FROM usage WHERE day = ?", day).toArray()[0]?.count ?? 0;
    const cap = Number(this.env.DAILY_SESSION_CAP || 0);

    // An existing user is not turned away by the cap; the cap limits how many NEW people the
    // shared pool takes on in a day. Otherwise a busy morning locks out the people already
    // depending on it, which is the opposite of what the cap is for.
    if (!row && cap > 0 && used >= cap) {
      return json(
        {
          error: "full",
          message:
            "The shared rendezvous is at capacity today. Try again tomorrow, or use your own Upstash credentials - see: cfucli relay set",
        },
        429
      );
    }

    if (row) {
      this.sql.exec("UPDATE users SET last_seen = ?, email = ? WHERE sub = ?", now, claims.email ?? row.email, claims.sub);
    } else {
      this.sql.exec(
        "INSERT INTO users (sub, email, state, first_seen, last_seen) VALUES (?, ?, 'approved', ?, ?)",
        claims.sub,
        claims.email ?? "",
        now,
        now
      );
      this.sql.exec(
        "INSERT INTO usage (day, count) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET count = count + 1",
        day
      );
    }

    return json({ ok: true, sub: claims.sub, email: claims.email ?? null });
  }

  // Admin. Guarded by a bearer token set with `wrangler secret put ADMIN_TOKEN`. Compared with a
  // constant-time comparison so the check cannot be walked character by character with timing.
  async admin(request, path) {
    const given = (request.headers.get("authorization") || "").replace(/^Bearer /, "");
    if (!this.env.ADMIN_TOKEN || !timingSafeEqual(given, this.env.ADMIN_TOKEN)) {
      return json({ error: "unauthorised" }, 401);
    }

    if (path === "/v1/admin/users") {
      return json({ users: this.sql.exec("SELECT * FROM users ORDER BY last_seen DESC LIMIT 500").toArray() });
    }
    if (path === "/v1/admin/usage") {
      return json({ usage: this.sql.exec("SELECT * FROM usage ORDER BY day DESC LIMIT 90").toArray() });
    }
    if (path === "/v1/admin/revoke" || path === "/v1/admin/approve") {
      const { sub, note } = await request.json().catch(() => ({}));
      if (!sub) return json({ error: "sub is required" }, 400);
      const state = path.endsWith("revoke") ? "revoked" : "approved";
      this.sql.exec("UPDATE users SET state = ?, note = ? WHERE sub = ?", state, note ?? null, sub);
      return json({ ok: true, sub, state });
    }
    return json({ error: "not found" }, 404);
  }
}

/**
 * Read the claims out of a Google id_token WITHOUT verifying its signature.
 *
 * That is safe only because of where this runs: the token came back on our own TLS connection,
 * directly from Google's token endpoint, in response to a request carrying our client secret.
 * There is no third party in that exchange who could have substituted it. Verification exists for
 * tokens handed to you by a client, and this one never was.
 *
 * If this function is ever reused for a token that arrived from a caller, it MUST verify the
 * signature against Google's JWKS first. Reading claims out of an attacker-supplied JWT without
 * checking the signature is the classic way to hand out somebody else's identity.
 */
function decodeIdToken(idToken) {
  if (!idToken) return null;
  const part = idToken.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

function timingSafeEqual(a, b) {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}
