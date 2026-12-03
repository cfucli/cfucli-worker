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

    // ---- sign-in, groups, presence: one directory for everyone ---------------------------
    if (path === "/v1/me" || path.startsWith("/v1/auth/") || path.startsWith("/v1/drive/")) {
      return env.DIRECTORY.get(env.DIRECTORY.idFromName("singleton")).fetch(request);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
