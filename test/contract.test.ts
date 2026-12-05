// Proves the session ops of the wire contract (cfucli prp 11-prp.02) against a running
// `bun x wrangler dev` on 127.0.0.1:8787.  Run:  bun test test/
//
// RELAY_URL overrides the address. The storage checks read the Durable Object's local SQLite
// files under .wrangler/state, so they only apply to local dev and are skipped elsewhere.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.RELAY_URL ?? "http://127.0.0.1:8787";
const WS_BASE = BASE.replace(/^http/, "ws");
const STATE_DIR = join(import.meta.dir, "..", ".wrangler", "state", "v3", "do", "cfucli-relay-SessionDO");

class Client {
  private ws!: WebSocket;
  private next = 1;
  private pending = new Map<number, (m: any) => void>();

  static async open(sid: string, token: string): Promise<Client> {
    const c = new Client();
    // bun's WebSocket takes headers as a non-standard option
    c.ws = new WebSocket(`${WS_BASE}/v1/s/${sid}`, { headers: { authorization: `Bearer ${token}` } } as any);
    c.ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      const resolve = c.pending.get(m.r);
      if (resolve) {
        c.pending.delete(m.r);
        resolve(m);
      } // a late answer to an r we no longer wait for is ignored, as the contract says
    };
    await new Promise<void>((ok, fail) => {
      c.ws.onopen = () => ok();
      c.ws.onerror = () => fail(new Error("websocket failed to open"));
    });
    return c;
  }

  call(op: string, args: Record<string, unknown> = {}, waitMs = 3000): Promise<any> {
    const r = this.next++;
    return new Promise((ok) => {
      const timer = setTimeout(() => {
        this.pending.delete(r);
        ok({ r, timedOut: true });
      }, waitMs);
      this.pending.set(r, (m) => {
        clearTimeout(timer);
        ok(m);
      });
      this.ws.send(JSON.stringify({ r, op, ...args }));
    });
  }

  close() {
    this.ws.close();
  }
}

const b64 = (s: string) => Buffer.from(s).toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString();

/** Rows matching `where` in the meta/spill tables of every local SessionDO database. */
function storageRows(table: "meta" | "spill", where: string, arg: string): any[] {
  if (!existsSync(STATE_DIR)) return [];
  const rows: any[] = [];
  for (const f of readdirSync(STATE_DIR).filter((f) => f.endsWith(".sqlite"))) {
    const db = new Database(join(STATE_DIR, f), { readonly: true });
    try {
      rows.push(...db.query(`SELECT * FROM ${table} WHERE ${where}`).all(arg));
    } catch {
      /* table not created in this file */
    } finally {
      db.close();
    }
  }
  return rows;
}

const sid = String(100_000_000 + Math.floor(Math.random() * 899_999_999));
const meta = `ucli:s:${sid}`;
const up = `ucli:x:${sid}:up`;
const down = `ucli:x:${sid}:down`;
let a: Client;
let b: Client;
let tokenA = "";

// The shared relay needs a signed-in machine on both ends (user, 2026-12-05); wrangler dev runs with DEV_AUTH:1.
async function signedIn(email: string): Promise<string> {
  const post = (p: string, body: unknown) => fetch(`${BASE}${p}`, { method: "POST", body: JSON.stringify(body) });
  const start = (await (await post("/v1/auth/start", { email, machine: "contract-test" })).json()) as any;
  await fetch(`${BASE}/v1/auth/dev?n=${start.nonce}&email=${encodeURIComponent(email)}`);
  return ((await (await post("/v1/auth/poll", start)).json()) as any).token;
}

beforeAll(async () => {
  tokenA = await signedIn(`host-${sid}@example.org`);
  a = await Client.open(sid, tokenA);
  b = await Client.open(sid, await signedIn(`viewer-${sid}@example.org`));
});
afterAll(() => {
  a?.close();
  b?.close();
});

describe(`session ${sid} on ${BASE}`, () => {
  test("/health", async () => {
    const h = await (await fetch(`${BASE}/health`)).json();
    expect(h).toEqual({ ok: true, service: "cfucli-relay", protocol: 2 });
  });

  test("two sockets on one session id both answer ping", async () => {
    expect((await a.call("ping")).pong).toBe(true);
    expect((await b.call("ping")).pong).toBe(true);
  });

  test("lastId on an empty stream is 0-0", async () => {
    expect(await a.call("lastId", { stream: down })).toMatchObject({ ok: true, id: "0-0" });
  });

  test("append on one socket, read on the other", async () => {
    const r1 = await a.call("append", { stream: up, payload: b64("one"), maxLen: 1000 });
    const r2 = await a.call("append", { stream: up, payload: b64("two"), maxLen: 1000 });
    expect(r1.ok).toBe(true);
    expect(r1.id).toMatch(/^\d+-\d+$/);
    const got = await b.call("read", { stream: up, from: "0-0", count: 10, blockMs: 0 });
    expect(got.records.map((x: any) => unb64(x.payload))).toEqual(["one", "two"]);
    expect(got.records.map((x: any) => x.id)).toEqual([r1.id, r2.id]);
    expect((await b.call("lastId", { stream: up })).id).toBe(r2.id);
    const after = await b.call("read", { stream: up, from: r1.id, count: 10, blockMs: 0 });
    expect(after.records.map((x: any) => x.id)).toEqual([r2.id]);
  });

  test("a parked read is answered by a later append from the other socket", async () => {
    const from = (await b.call("lastId", { stream: down })).id;
    const t0 = Date.now();
    const parked = b.call("read", { stream: down, from, count: 10, blockMs: 5000 }, 5000);
    await Bun.sleep(300);
    const appended = await a.call("append", { stream: down, payload: b64("pushed"), maxLen: 1000 });
    const got = await parked;
    expect(got.timedOut).toBeUndefined();
    expect(got.ok).toBe(true);
    expect(got.records.map((x: any) => [x.id, unb64(x.payload)])).toEqual([[appended.id, "pushed"]]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("a parked read with nothing arriving: the client gives up, the server stays silent", async () => {
    const from = (await b.call("lastId", { stream: down })).id;
    const got = await b.call("read", { stream: down, from, count: 10, blockMs: 500 }, 500);
    expect(got.timedOut).toBe(true);
  });

  test("trim drops every entry with id <= minId", async () => {
    const s = `ucli:n:${sid}:up`;
    const ids: string[] = [];
    for (const p of ["t1", "t2", "t3"]) ids.push((await a.call("append", { stream: s, payload: b64(p), maxLen: 1000 })).id);
    expect(await a.call("trim", { stream: s, minId: ids[1] })).toMatchObject({ ok: true, trimmed: 2 });
    const rest = await b.call("read", { stream: s, from: "0-0", count: 10, blockMs: 0 });
    expect(rest.records.map((x: any) => x.id)).toEqual([ids[2]]);
  });

  test("maxLen drops the oldest", async () => {
    const s = `ucli:x:${sid}:capped`;
    for (let i = 0; i < 5; i++) await a.call("append", { stream: s, payload: b64(`m${i}`), maxLen: 3 });
    const got = await b.call("read", { stream: s, from: "0-0", count: 10, blockMs: 0 });
    expect(got.records.map((x: any) => unb64(x.payload))).toEqual(["m2", "m3", "m4"]);
  });

  test("putMeta merges fields and is persisted", async () => {
    await a.call("putMeta", { key: meta, fields: { host: "h1", cols: "80" }, ttlMs: 60000 });
    await b.call("putMeta", { key: meta, fields: { viewer: "v1", cols: "120" } });
    const got = await a.call("getMeta", { key: meta });
    expect(got.fields).toMatchObject({ host: "h1", viewer: "v1", cols: "120" });
    if (existsSync(STATE_DIR)) {
      const rows = storageRows("meta", "key = ?", meta);
      expect(rows.length).toBe(1);
      expect(JSON.parse(rows[0].fields)).toMatchObject({ host: "h1", viewer: "v1", cols: "120" });
    }
  });

  test("a beat-only putMeta is visible in getMeta but not written to storage", async () => {
    const beat = String(Date.now());
    expect((await a.call("putMeta", { key: meta, fields: { beat } })).stored).toBe(true);
    expect((await b.call("getMeta", { key: meta })).fields).toMatchObject({ host: "h1", beat });
    if (existsSync(STATE_DIR)) {
      const rows = storageRows("meta", "key = ?", meta);
      expect(JSON.parse(rows[0].fields).beat).not.toBe(beat);
    }
    // ...and a beat together with a real change persists, beat included.
    const beat2 = String(Date.now() + 1);
    await a.call("putMeta", { key: meta, fields: { beat: beat2, ended: "1" } });
    if (existsSync(STATE_DIR)) {
      expect(JSON.parse(storageRows("meta", "key = ?", meta)[0].fields)).toMatchObject({ beat: beat2, ended: "1" });
    }
  });

  test("getMeta on an absent key is an empty object; ttl -2 then -1", async () => {
    const k = `ucli:s:${sid}x`; // different session id -> must be refused, see next test
    expect((await a.call("ttl", { key: up })).ttl).toBe(-1);
    expect((await a.call("ttl", { key: `ucli:x:${sid}:never` })).ttl).toBe(-2);
    expect((await a.call("getMeta", { key: `ucli:n:${sid}:none` })).fields).toEqual({});
    expect((await a.call("getMeta", { key: k })).ok).toBe(false);
  });

  test("a key outside the session is refused", async () => {
    for (const key of ["ucli:presence", "ucli:live", `ucli:s:999999999`, `ucli:x:999999999:up`, "other:thing"]) {
      const res = await a.call("getMeta", { key });
      expect(res).toMatchObject({ ok: false, error: `key outside this session: ${key}` });
    }
    const res = await a.call("append", { stream: "ucli:x:999999999:up", payload: b64("x"), maxLen: 10 });
    expect(res.ok).toBe(false);
  });

  test("touch and delete", async () => {
    expect((await a.call("touch", { key: meta, ttlMs: 1000 })).ok).toBe(true);
    const d = await a.call("delete", { keys: [`ucli:x:${sid}:capped`, `ucli:x:${sid}:never`] });
    expect(d).toMatchObject({ ok: true, deleted: 1 });
    expect((await a.call("lastId", { stream: `ucli:x:${sid}:capped` })).id).toBe("0-0");
  });

  test(
    "entries left unconsumed spill to storage after ~5 s and are still read back in order",
    async () => {
      const s = `ucli:x:${sid}:spill`;
      const id1 = (await a.call("append", { stream: s, payload: b64("old"), maxLen: 1000 })).id;
      await Bun.sleep(10_500);
      const id2 = (await a.call("append", { stream: s, payload: b64("new"), maxLen: 1000 })).id;
      if (existsSync(STATE_DIR)) expect(storageRows("spill", "stream = ?", s).length).toBe(1);
      const got = await b.call("read", { stream: s, from: "0-0", count: 10, blockMs: 0 });
      expect(got.records.map((x: any) => [x.id, unb64(x.payload)])).toEqual([
        [id1, "old"],
        [id2, "new"],
      ]);
      expect((await b.call("trim", { stream: s, minId: id2 })).trimmed).toBe(2);
      if (existsSync(STATE_DIR)) expect(storageRows("spill", "stream = ?", s).length).toBe(0);
    },
    20_000
  );
});

describe("the shared relay needs sign-in (user, 2026-12-05)", () => {
  test("a session socket without a signed-in machine is refused with a readable reason", async () => {
    const r = await fetch(`${BASE}/v1/s/${sid}`, { headers: { upgrade: "websocket" } });
    expect(r.status).toBe(401);
    expect(((await r.json()) as any).error).toContain("cfucli login");
    const bad = await fetch(`${BASE}/v1/s/${sid}`, { headers: { upgrade: "websocket", authorization: "Bearer nope" } });
    expect(bad.status).toBe(401);
  });

  test("session traffic is charged to the person who sent it", async () => {
    const usage = async () => (await (await fetch(`${BASE}/v1/relay/usage`, { headers: { authorization: `Bearer ${tokenA}` } })).json()) as any;
    const before = (await usage()).usedBytes;
    const s2 = String(100_000_000 + Math.floor(Math.random() * 899_999_999));
    const c = await Client.open(s2, tokenA);
    const payload = Buffer.alloc(200_000, 7).toString("base64");
    for (let i = 0; i < 3; i++) await c.call("append", { stream: `ucli:x:${s2}:up`, payload, maxLen: 100 });
    c.close(); // the uncharged rest goes out when the socket leaves
    await Bun.sleep(1000);
    expect((await usage()).usedBytes).toBeGreaterThanOrEqual(before + 600_000);
  });
});
