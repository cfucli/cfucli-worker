# cfucli-relay

The rendezvous two copies of [cfucli](https://github.com/cfucli/cfucli) meet through, and the directory where people sign in, form groups and ask each other to connect. A Cloudflare Worker with two Durable Objects, written in TypeScript and sized to run inside the free plan.

## What it does, and what it cannot do

Each session id is one Durable Object, `SessionDO`. Both ends of a session open a WebSocket to `/v1/s/<sessionId>` and land in the same object. Over that socket they use the same small set of operations the cfucli client already uses with Redis: append-only streams (one per direction), a small meta hash for the session, and some housekeeping. So the client's handshake, terminal frames, file transfer and LAN-direct logic work unchanged; only the transport underneath changes.

It cannot read any of it. The client encrypts every payload end to end before anything reaches here (X25519 to agree a key per session, AES-256-GCM over the frames), so what this Worker holds is ciphertext it has no key for. It never decodes, inspects or logs a payload, and Cloudflare's request logs are switched off (`observability.enabled = false`).

**If you change one thing in this repository, do not make it inspect or index what crosses it.** A relay that starts looking at payloads becomes a database of other people's terminals.

## The wire protocol

One JSON object per WebSocket text frame. A request carries `r`, an integer the client chooses, and the response echoes it:

```
{"r":17,"op":"append","stream":"ucli:x:123456789:up","payload":"<base64>","maxLen":1000}
{"r":17,"ok":true,"id":"1761030000000-0"}
{"r":18,"op":"getMeta","key":"ucli:presence"}
{"r":18,"ok":false,"error":"key outside this session: ucli:presence"}
```

Ops: `ping`, `append {stream,payload,maxLen}`, `read {stream,from,count,blockMs}`, `lastId {stream}`, `trim {stream,minId}`, `putMeta {key,fields,ttlMs?}`, `getMeta {key}`, `touch {key,ttlMs}`, `ttl {key}`, `delete {keys}`. Ids are Redis-style `<epochMillis>-<seq>`; `"0-0"` means "from the start" and is what `lastId` returns for an empty stream. A socket may touch only its own session's keys: `ucli:s:<sid>`, `ucli:x:<sid>:<dir>`, `ucli:n:<sid>:<dir>`.

A `read` with nothing to return and `blockMs > 0` is parked and answered the moment something is appended to that stream, by either socket. The server sets no timer for this: the client stops waiting after `blockMs` and ignores a late answer.

The full contract, which the Java client is built against, is `11-prp.02.worker-protocol.md` in the cfucli workspace.

## Why it is built this way: the free plan

Free-plan Durable Objects allow 100,000 requests a day, 13,000 GB-seconds of duration a day, 100,000 SQLite rows written a day and 5 GB of storage, shared by everyone on one deployment. Incoming WebSocket messages are billed at 20 to 1; outgoing ones are free. An object that has been idle for about ten seconds hibernates and stops billing duration, but loses its in-memory state (socket attachments survive). Each rule below follows from those numbers, so do not "simplify" them away:

1. **Hibernation API only.** `ctx.acceptWebSocket` with `webSocketMessage` / `webSocketClose`, never `ws.accept()` and `addEventListener`. Otherwise every connected but idle session (most of a real session, since people think between commands) keeps the object resident.
2. **Streams live in memory.** A live session reads and trims within milliseconds, so normal traffic writes nothing to storage. Ids are time-based, so they keep increasing across hibernation.
3. **Only what sits unconsumed is spilled.** Five seconds after an append, entries still present that are more than four seconds old go to a SQLite table and leave memory, and the check repeats while anything remains. A pending timer keeps the object awake, so nothing that exists only in memory can be lost to hibernation. Reads and trims consult both places. A healthy session writes zero rows.
4. **Parked reads live in the socket attachment** (`{sid, waits, beats}`, well under 2 KB), so they survive hibernation. An append walks `ctx.getWebSockets()` and answers every waiter on that stream.
5. **The heartbeat is not persisted on its own.** The host writes `beat` every 30 seconds; storing each one would be about 2,900 row writes per session per day. A `putMeta` that changes nothing except `beat` is kept in the writer's socket attachment and in memory; `getMeta` overlays the newest beat it can find. Any other change persists the whole hash, the beat included, and a socket's last beat is written once when that socket closes.
6. **Expiry by alarm, not per key.** Nothing expires while any socket is connected. Ten minutes after the last one closes, an alarm deletes everything the object holds. `touch` and `ttlMs` are accepted and otherwise ignored; the client already enforces its own session limits, and a second, disagreeing timeout here would only cause disconnections nobody could explain.
7. **Payloads are never inspected and nothing is logged.**

## The directory: sign-in, groups, who is online

`DirectoryDO` (one instance) is what lets people find each other without reading a session id and password aloud. Contract: `prp/000B04-phase2-protocol.md` in the cfucli workspace.

- **Sign-in** is Google's ordinary web flow, made to work for a terminal: cfucli asks for a link, the person opens it in any browser (a phone is fine), and cfucli collects the result by polling with a secret that never appears in a URL. No port is opened on the person's computer. Scopes are `openid email` only. The page before Google says on which computer the sign-in will land, because the one way to abuse this kind of flow is to send someone a link you started and collect their account.
- **Groups** are joined only by invite code, made by a member in the app and handed over by any means. A member chooses which of their computers are in a group.
- **You connect to a person, not a computer.** Others see only that you are online. A request rings every one of your online computers in that group; the first to answer wins and the rest are told.
- **Presence is not stored.** A computer is online while it holds its socket here (hibernation API, with an automatic `ping`/`pong` that does not wake the object).
- **Kept:** email, sign-in dates, computer names and token hashes, groups and memberships, invite codes until they expire, requests for two minutes. **Never kept:** IP addresses, who connected to whom, anything typed.

A machine that does not sign in still works exactly as before, by session id and password.

## Develop and test locally

No Cloudflare account is needed for this.

```bash
bun install                 # bunfig.toml only accepts package versions at least 14 days old
bun run typecheck
node node_modules/wrangler/bin/wrangler.js dev --local --port 8787 --ip 127.0.0.1 --var DEV_AUTH:1
bun test test/              # in a second terminal; RELAY_URL=... to point it elsewhere
```

`test/contract.test.ts` opens two sockets on one random session id and checks every op, including a parked read answered by the other socket, the beat-only rule (it reads the object's local SQLite file under `.wrangler/state` to confirm the beat never reached storage) and the spill path.

`test/directory.test.ts` signs four machines in through the dev route (two of them one person) and walks the directory: invite codes, who sees whom, a request ringing both of one person's machines with the first answer winning, sign-out and account deletion.

## Deploy it

Everything here needs a Cloudflare account (the free tier is enough) and a Google OAuth client.

**1. Pick the subdomain.** In the dashboard under Workers & Pages, set your account subdomain. Names are globally unique and first come, first served.

**2. Create the Google OAuth client.** In Google Cloud Console, Google Auth Platform: app name, support email, audience External, then **Publish app** (with only `openid email`, no logo and a few domains, no verification is needed; left in Testing, only listed test users can sign in). Then create a client of type **Web application** with the redirect URI `https://<your worker>/v1/auth/callback` (and `http://127.0.0.1:8787/v1/auth/callback` for local testing). Put its client id in `wrangler.jsonc` under `vars.GOOGLE_CLIENT_ID`.

**3. Put the secret in.** Never in `wrangler.jsonc`, never on a command line:

```bash
wrangler secret put GOOGLE_CLIENT_SECRET
```

**4. Deploy.** With an API token from the "Edit Cloudflare Workers" template (no zone needed) in `CLOUDFLARE_API_TOKEN`, or after `wrangler login`:

```bash
node node_modules/wrangler/bin/wrangler.js deploy
```

The address it prints is a stable, public HTTPS endpoint. Put it into `config/relay.json` in the [site repository](https://github.com/cfucli/cfucli.github.io) and set `status` to `live`, and every installed copy picks it up without anyone downloading anything.

## Endpoints

```
GET  /health                     {"ok":true,"service":"cfucli-relay","protocol":2}
WS   /v1/s/<sessionId>           one socket per session; the session ops
WS   /v1/me                      Authorization: Bearer <token>; the directory ops
POST /v1/auth/start              {email?, machine} -> {nonce, secret, url, pollMs}
GET  /v1/auth/go?n=              the page before Google
GET  /v1/auth/callback           where Google returns
POST /v1/auth/poll               {nonce, secret} -> 202 pending | 200 {token, ...} once
GET  /v1/auth/dev?n=&email=      local testing only, when started with --var DEV_AUTH:1
WS   /v1/relay?t=<token hex>     Authorization: Bearer <token>; the transit relay, metered per person
WS   /v1/relay?key=&t=           an own copy only (RELAY_KEY secret set): admitted by the key, unmetered
GET  /v1/relay/usage             Authorization: Bearer <token>; this month's relay use and quota
```

## Three things that will bite you

**`new_sqlite_classes`, not `new_classes`.** The key-value Durable Object backend is a paid-plan feature; the free plan has only ever offered the SQLite-backed one. Getting this wrong is the most common reason a first deploy of this shape fails on a free account, and the error does not point at the migration.

**The hibernation API, not `addEventListener`.** `SessionDO` accepts sockets with `ctx.acceptWebSocket` so that a session which is connected but idle costs no billed duration. With `addEventListener` the object stays resident, and a handful of quiet sessions would use up the daily compute allowance on their own. It is also why everything that must outlive a quiet minute (the session id, parked reads, heartbeats) is kept in the socket attachment: instance fields do not survive hibernation.

**Run wrangler on Node, not on Bun.** Under Bun's runtime, `wrangler dev` (4.148) prints "Ready", then its internal proxy loses its controller WebSocket (`PROXY CONTROLLER WEBSOCKET CLOSED 1006`) and holds every request for ever: connections open, nothing ever comes back. `bun x wrangler` and `bun run dev` both pick Bun when there is no real `node` on the PATH. Use Bun for installing, type-checking and the tests, and start wrangler itself with `node`.

## Free plan limits

Shared by everyone using the same deployment; they reset daily at 00:00 UTC:

- 100,000 Worker requests per day
- 100,000 Durable Object requests per day (incoming WebSocket messages count 20 to 1)
- 13,000 GB-seconds of Durable Object duration per day
- 100,000 SQLite rows written per day, 5 GB stored
- SQLite-backed Durable Objects only

They fail cleanly when exhausted and reset. There is no usage-based billing to spike.

## The relay and its quotas

`/v1/relay` is a transit relay for warren's relay-v2 "websocket" hints: each side's first binary message is `please relay <token hex> for side <side hex>\n`, both get `ok\n` once two different sides are there, then binary messages pass unchanged. It is used only when no direct or hole-punched path works.

Signed-in people only: the directory admits a socket before the upgrade, so a refusal is a plain HTTP error with a readable reason (401 not signed in, 429 over quota). Each side is metered to its own person for what it sends, in bytes and in Cloudflare request units (an incoming message is 1/20 of a request; forwarding is free; so warren sends 1 MiB messages). The count reaches the directory every 8 MiB and at close; stopped mid-transfer, both sockets close with code 4003.

Nobody has a monthly quota; the relay is a daily budget (prp 000Y in the cfucli workspace). The monthly budget (`RELAY_MONTHLY_BYTES`, 200 GiB) over thirty days is the day's pool (about 6.7 GiB). The pool is divided into one share per registered person, active or not: the 30-day average of registered users (a daily snapshot is kept), rounded up to the next hundred, never below 200. 200 people get about 34 MB a day each; 250 registered make it 300 shares. A person within their share always relays. Past it they may still relay while the day has room; once 80% of the pool (or of the day's Cloudflare units) is used, only people within their share go on, and when it is used up nobody does. Everything resets at 00:00 UTC, the moment the free plan's own daily limits reset. Signaling (sessions, the directory, sign-in) is never metered.

`GET /v1/relay/usage` answers by day: `period: "day"`, `usedBytes` (today), `quotaBytes` (the share), `leftBytes`, `resetAt` (next 00:00 UTC), `poolBytes`, `poolUsedBytes`, `users`, `over`, `busy`, `refused`. Clients up to 0.6.0 read the first five, so they show a sane day line.

Configurable with vars, no code change: `RELAY_DAILY_UNITS` (60000: the free plan's 100,000 daily requests less room for signaling), `RELAY_MONTHLY_BYTES`, `RELAY_MIN_USERS` (200), `RELAY_USER_STEP` (100), `RELAY_ENABLED` (0 switches the relay off). Tests: `test/quota.test.ts` (pure, no server) and `test/relay.test.ts` (a wrangler dev with the vars in its header, started fresh: session traffic counts against the tiny test pool too).

Someone who relays a lot runs their own copy: set the `RELAY_KEY` secret, deploy, and give cfucli `cfucli relay own "https://<their worker>/?key=<key>"`. A socket with the right key is admitted without sign-in and not metered: the quota there is their own plan's. The step-by-step guide is `docs/own-relay.md` in the cfucli repository.
