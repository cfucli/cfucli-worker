# cfucli-relay

The rendezvous two copies of [cfucli](https://github.com/cfucli/cfucli) meet through, and the gate in front of it. A Cloudflare Worker with two Durable Objects, sized to run inside the free plan.

## What it does, and what it cannot do

Two peers open a WebSocket to the same session id, land in the same Durable Object, and it copies bytes from one to the other. That is the entire rendezvous.

It cannot read any of it. The client encrypts every frame end to end before anything reaches here — X25519 to agree a key per session, AES-256-GCM over the frames — so what crosses this Worker is ciphertext it holds no key for. Nothing is written to storage, nothing is logged, and there is no endpoint that can read a frame back, because no frame is ever kept.

That is not only a privacy property, it is the deployment model. No traffic retained means no storage to pay for and no always-on server to keep alive, which is what makes a free plan sufficient.

**If you change one thing in this repository, do not make it keep frames.** A pipe that starts retaining becomes a database of other people's terminals.

## The gate

Anyone can run their own copy of this Worker and point their own cfucli at it, in which case there is no gate at all. The gate exists only for the *shared* instance, where one Cloudflare account's daily allowance is spread across everybody.

Google's device authorisation flow establishes who someone is. A terminal has no browser to redirect back into, so the ordinary web OAuth flow does not apply — the user is shown a short code, approves on their own phone, and this Worker polls Google for the result. That yields a stable Google subject id, which means a person who is turned away cannot simply come back as a new anonymous token.

Two refusals, kept separate because they mean different things to the person reading them:

- **full** — the shared pool took on its quota of new people today. Try tomorrow, or use your own rendezvous. Existing users are never refused by the cap; a cap that locks out the people already depending on the service is doing the opposite of its job.
- **revoked** — this specific account is cut off. Comes with a note explaining why.

## Deploy it

Everything here needs a Cloudflare account (free tier is enough) and, if you want the gate, a Google OAuth client.

```bash
npm install -g wrangler        # or: bun add -g wrangler
wrangler login
```

**1. Pick the subdomain.** In the dashboard under Workers & Pages, set your account subdomain. Names are globally unique and first come first served, so claim `cfucli` if you want `cfucli-relay.cfucli.workers.dev`.

**2. Create the Google OAuth client**, if you want the gate. In Google Cloud Console, create credentials of type **TVs and Limited Input devices** — not "Web application". That client type is what the device flow requires, and it is the reason no redirect URI has to be registered anywhere.

**3. Put the secrets in.** Never in `wrangler.jsonc`, never on a command line that lands in shell history:

```bash
wrangler secret put GOOGLE_CLIENT_SECRET
wrangler secret put ADMIN_TOKEN
```

Then set the non-secret client id in `wrangler.jsonc` under `vars.GOOGLE_CLIENT_ID`.

**4. Deploy.**

```bash
wrangler deploy
```

The address it prints is a real, stable, public HTTPS endpoint. Put it into `config/relay.json` in the [site repository](https://github.com/cfucli/cfucli.github.io) and set `status` to `live`, and every installed copy picks it up without anyone downloading anything.

## Endpoints

```
GET  /health                          liveness; says nothing about who is connected
WS   /v1/relay/<sessionId>?role=host|viewer

POST /v1/device/start                 begin the Google device flow
POST /v1/device/poll                  {device_code} - poll until the user approves

GET  /v1/admin/users                  Bearer ADMIN_TOKEN
GET  /v1/admin/usage
POST /v1/admin/revoke                 {sub, note}
POST /v1/admin/approve                {sub, note}
```

## Two things that will bite you

**`new_sqlite_classes`, not `new_classes`.** The key-value Durable Object backend is a paid-plan feature; the free plan has only ever offered the SQLite-backed one. Getting this wrong is the most common reason a first deploy of this shape fails on a free account, and the error does not point at the migration.

**The hibernation API, not `addEventListener`.** `RelayDO` accepts sockets with `ctx.acceptWebSocket` so that a session which is connected but idle — which is most of any real session, because people think between commands — costs no billed duration. With `addEventListener` the object stays resident and a handful of quiet sessions would consume the daily compute allowance on their own. This is also why the role is carried as a socket *tag*: instance fields do not survive hibernation.

## Free plan limits

Shared across everyone using the same deployment, and they reset daily at 00:00 UTC:

- 100,000 Worker requests per day
- 100,000 Durable Object requests per day
- 13,000 GB-seconds of Durable Object duration per day
- SQLite-backed Durable Objects only

They fail cleanly when exhausted and reset. There is no usage-based billing to spike.
