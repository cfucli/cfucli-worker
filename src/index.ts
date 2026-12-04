/**
 * cfucli-relay - the rendezvous, and the directory beside it.
 *
 * Two jobs, deliberately kept apart:
 *
 *   1. A rendezvous. Each session id is one Durable Object (SessionDO) that speaks the same small
 *      set of ops the Java client already uses against Upstash: append-only streams, a meta hash,
 *      and housekeeping. The contract is prp/000B03-worker-protocol.md in the cfucli workspace.
 *
 *   2. A directory. Google sign-in, groups with invite codes, who is online, and connect requests
 *      to a person (DirectoryDO). The contract is prp/000B04-phase2-protocol.md.
 *
 * WHAT THIS SERVER CAN SEE. Nothing that matters. The client encrypts every payload end to end -
 * X25519 to agree a per-session key, AES-256-GCM over the frames - before anything reaches here.
 * Payloads are opaque base64 to this Worker; it never decodes, inspects or logs them.
 */

import { CORS, json, type Env } from "./util";

export { SessionDO } from "./session";
export { DirectoryDO } from "./directory";
export { RelayDO } from "./relay";

// Today's ids are nine digits; the wider pattern also covers them and leaves room for longer ones.
const SESSION_PATH = /^\/v1\/s\/([A-Za-z0-9_-]{6,64})$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // Liveness. Deliberately says nothing about who is connected or how many sessions exist.
    if (path === "/health") return json({ ok: true, service: "cfucli-relay", protocol: 2 });

    // ---- the rendezvous: one WebSocket per session ----------------------------------------
    const s = path.match(SESSION_PATH);
    if (s) {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "expected a websocket upgrade" }, 426);
      }
      return env.SESSION.get(env.SESSION.idFromName(s[1])).fetch(request);
    }

    // ---- the transit relay: signed in only, metered per person (prp/000M02) ----------------
    if (path === "/v1/relay") return relay(request, env, url);

    // ---- sign-in, groups, presence, relay usage: one directory for everyone ---------------
    if (path === "/v1/relay/usage" || path === "/v1/me" || path.startsWith("/v1/auth/") || path.startsWith("/v1/drive/")) {
      return env.DIRECTORY.get(env.DIRECTORY.idFromName("singleton")).fetch(request);
    }

    return json({ error: "not found" }, 404);
  },

  // Daily: the month quota follows the number of people active this month.
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(directory(env).fetch("https://directory/internal/relay/recompute", { method: "POST" }));
  },
} satisfies ExportedHandler<Env>;

const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("singleton"));

/**
 * `WS /v1/relay?t=<transit relay token hex>` with the machine's Bearer token. The directory admits
 * (signed in, quota left, not over today's fair share) before the upgrade, so a refusal arrives as
 * a plain HTTP error with a readable reason; then the token names the RelayDO that pairs the two sides.
 */
async function relay(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected a websocket upgrade" }, 426);
  const t = url.searchParams.get("t") ?? "";
  if (!/^[0-9a-f]{16,128}$/.test(t)) return json({ error: "missing or bad relay token (?t=<hex>)" }, 400);
  // Someone's own copy of this Worker (cfucli relay own): their RELAY_KEY secret admits their machines, unmetered,
  // since the quota there is their own Cloudflare plan's.
  const key = url.searchParams.get("key");
  if (env.RELAY_KEY && key) {
    if (key !== env.RELAY_KEY) return json({ error: "wrong relay key" }, 403);
    return env.RELAY.get(env.RELAY.idFromName(t)).fetch(new Request(request.url, { headers: request.headers }));
  }
  const admit = await directory(env).fetch("https://directory/internal/relay/admit", { headers: { authorization: request.headers.get("authorization") ?? "" } });
  if (!admit.ok) return new Response(admit.body, { status: admit.status, headers: { "content-type": "application/json; charset=utf-8", ...CORS } });
  const { userId } = (await admit.json()) as { userId: string };
  const headers = new Headers(request.headers);
  headers.set("x-cfucli-user", userId);
  return env.RELAY.get(env.RELAY.idFromName(t)).fetch(new Request(request.url, { headers }));
}
