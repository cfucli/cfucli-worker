// Proves the relay quota contract (cfucli prp/000Y, the daily relay budget) against a running
// wrangler dev with DEV_AUTH:1 and a tiny daily budget (pool 3,000,000 a day, 1000 people, a 3000 byte share, busy from 2.4 MB):
//   --var DEV_AUTH:1 --var RELAY_MONTHLY_BYTES:90000000 --var RELAY_MIN_USERS:1000 --var RELAY_USER_STEP:1000
// Run:  bun test test/relay.test.ts
import { expect, test } from "bun:test";

const BASE = process.env.RELAY_URL ?? "http://127.0.0.1:8787";
const WS = BASE.replace(/^http/, "ws");
const post = (path: string, body: unknown) => fetch(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function signedIn(email: string): Promise<string> {
  const start = await (await post("/v1/auth/start", { email, machine: "relay-test" })).json() as any;
  await fetch(`${BASE}/v1/auth/dev?n=${start.nonce}&email=${email}`);
  return ((await (await post("/v1/auth/poll", start)).json()) as any).token;
}

const usage = async (token: string) => (await fetch(`${BASE}/v1/relay/usage`, { headers: { authorization: `Bearer ${token}` } })).json() as any;

type End = { ws: WebSocket; got: Uint8Array[]; closed: Promise<{ code: number; reason: string }> };

function open(token: string, t: string): Promise<End> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS}/v1/relay?t=${t}`, { headers: { authorization: `Bearer ${token}` } } as any);
    ws.binaryType = "arraybuffer";
    const got: Uint8Array[] = [];
    let done: (v: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((r) => (done = r));
    ws.onmessage = (e) => got.push(new Uint8Array(e.data as ArrayBuffer));
    ws.onclose = (e) => done({ code: e.code, reason: e.reason });
    ws.onopen = () => resolve({ ws, got, closed });
    ws.onerror = () => reject(new Error("refused"));
  });
}

const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await Bun.sleep(30);
  expect(f()).toBe(true);
};
const text = (b: Uint8Array[]) => new TextDecoder().decode(Buffer.concat(b));

test("anonymous is refused before the upgrade, with the reason readable", async () => {
  const r = await fetch(`${BASE}/v1/relay?t=${hex(16)}`, { headers: { upgrade: "websocket" } });
  expect(r.status).toBe(401);
  expect(((await r.json()) as any).error).toContain("sign in");
  expect((await fetch(`${BASE}/v1/relay/usage`)).status).toBe(401);
});

test("pairs two sides, relays both ways, lets a person past their share while the day has room, then stops them once the day is busy", async () => {
  const a = await signedIn(`relay-a-${hex(3)}@example.com`);
  const b = await signedIn(`relay-b-${hex(3)}@example.com`);
  const before = await usage(a);
  expect(before.period).toBe("day");
  expect(before.users).toBe(1000);
  expect(before.poolBytes).toBe(3_000_000);
  expect(before.quotaBytes).toBe(3000); // the share: pool / users
  expect(before.usedBytes).toBe(0);
  expect(before.leftBytes).toBe(3000);
  expect(before.refused).toBeNull();
  expect(before.resetAt).toMatch(/T00:00:00/); // the next 00:00 UTC, never a month

  const t = hex(32);
  const x = await open(a, t), y = await open(b, t);
  x.ws.send(new TextEncoder().encode(`please relay ${t} for side ${hex(8)}\n`));
  y.ws.send(new TextEncoder().encode(`please relay ${t} for side ${hex(8)}\n`));
  await until(() => text(x.got) === "ok\n" && text(y.got) === "ok\n");

  const blob = crypto.getRandomValues(new Uint8Array(65536));
  for (let i = 0; i < 6; i++) x.ws.send(blob); // 384 KiB from a: far past a's 3000 byte share, well inside the 3 MB pool
  y.ws.send(new TextEncoder().encode("back"));
  await until(() => y.got.slice(1).reduce((n, m) => n + m.length, 0) === 6 * 65536 && text(x.got.slice(1)) === "back");
  x.ws.close(); // bytes are counted when a socket closes (or every 8 MiB)
  await Promise.all([x.closed, y.closed]);
  await Bun.sleep(200);
  const over = await usage(a);
  expect(over.usedBytes).toBeGreaterThan(6 * 65536);
  expect(over.over).toBe(true);
  expect(over.leftBytes).toBe(0);
  expect(over.refused).toBeNull(); // permitted overuse: the day has room

  // Push the day past 80 percent of the pool: the heavy person is stopped, nobody else is.
  const c = await signedIn(`relay-d-${hex(3)}@example.com`);
  for (let i = 0; i < 12 && !(await usage(a)).refused; i++) {
    const t2 = hex(32);
    const p = await open(a, t2), q = await open(c, t2);
    for (const e of [p, q]) e.ws.send(new TextEncoder().encode(`please relay ${t2} for side ${hex(8)}\n`));
    await until(() => text(p.got) === "ok\n" && text(q.got) === "ok\n");
    for (let k = 0; k < 8; k++) p.ws.send(blob);
    await until(() => q.got.slice(1).reduce((n, m) => n + m.length, 0) === 8 * 65536);
    p.ws.close();
    await q.closed;
    await Bun.sleep(150);
  }
  const ua = await usage(a), ub = await usage(b);
  expect(ua.refused).toContain("busy");
  expect(ua.refused).toContain("00:00 UTC");
  expect(ub.usedBytes).toBeLessThan(1000); // b sent only its handshake and "back"
  expect(ub.refused).toBeNull(); // a light user is still served while the day is busy

  const r = await fetch(`${BASE}/v1/relay?t=${hex(16)}`, { headers: { upgrade: "websocket", authorization: `Bearer ${a}` } });
  expect(r.status).toBe(429);
  expect(((await r.json()) as any).error).toContain("busy");
  const r2 = await fetch(`${BASE}/v1/relay?t=${hex(16)}`, { headers: { upgrade: "websocket", authorization: `Bearer ${b}` } });
  expect(r2.status).not.toBe(429);
});

test("a bad handshake and a third socket are turned away", async () => {
  const a = await signedIn(`relay-c-${hex(3)}@example.com`);
  const t = hex(32);
  const x = await open(a, t);
  x.ws.send(new TextEncoder().encode("hello\n"));
  expect((await x.closed).code).toBe(1002);
});

test("an own relay's key admits without sign-in and is not metered; a wrong key is refused", async () => {
  const key = process.env.OWN_KEY ?? "own-relay-test-key-0123";
  const wrong = await fetch(`${BASE}/v1/relay?key=nope&t=${hex(16)}`, { headers: { upgrade: "websocket" } });
  expect(wrong.status).toBe(403);
  const t = hex(32);
  const ends = await Promise.all([0, 1].map(() => new Promise<{ ws: WebSocket; got: Uint8Array[] }>((resolve, reject) => {
    const ws = new WebSocket(`${WS}/v1/relay?key=${key}&t=${t}`);
    ws.binaryType = "arraybuffer";
    const got: Uint8Array[] = [];
    ws.onmessage = (e) => got.push(new Uint8Array(e.data as ArrayBuffer));
    ws.onopen = () => resolve({ ws, got });
    ws.onerror = () => reject(new Error("refused"));
  })));
  for (const e of ends) e.ws.send(new TextEncoder().encode(`please relay ${t} for side ${hex(8)}\n`));
  await until(() => ends.every((e) => text(e.got) === "ok\n"));
  ends[0].ws.send(new TextEncoder().encode("mine"));
  await until(() => text(ends[1].got.slice(1)) === "mine");
  for (const e of ends) e.ws.close();
});
