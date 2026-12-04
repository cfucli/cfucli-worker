// The user's rule (2026-12-04): when the day runs short, only those over their share are refused, never
// everyone. Needs its own wrangler dev with a tiny day:  --var DEV_AUTH:1 --var RELAY_DAILY_UNITS:10
// Run:  RELAY_URL=http://127.0.0.1:8798 bun test test/relay-fair.test.ts
import { expect, test } from "bun:test";

const BASE = process.env.RELAY_URL ?? "http://127.0.0.1:8798";
const WS = BASE.replace(/^http/, "ws");
const post = (path: string, body: unknown) => fetch(`${BASE}${path}`, { method: "POST", body: JSON.stringify(body) });
const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function signedIn(email: string): Promise<string> {
  const start = await (await post("/v1/auth/start", { email, machine: "fair-test" })).json() as any;
  await fetch(`${BASE}/v1/auth/dev?n=${start.nonce}&email=${email}`);
  return ((await (await post("/v1/auth/poll", start)).json()) as any).token;
}
const usage = async (token: string) => (await fetch(`${BASE}/v1/relay/usage`, { headers: { authorization: `Bearer ${token}` } })).json() as any;

test("a heavy user is told the relay is busy; a light user still gets through", async () => {
  const heavy = await signedIn(`heavy-${hex(3)}@example.com`);
  const light = await signedIn(`light-${hex(3)}@example.com`);
  const t = hex(32);
  const ws = new WebSocket(`${WS}/v1/relay?t=${t}`, { headers: { authorization: `Bearer ${heavy}` } } as any);
  await new Promise((r) => (ws.onopen = r));
  const closed = new Promise((r) => (ws.onclose = r));
  ws.send(new TextEncoder().encode(`please relay ${t} for side ${hex(8)}\n`));
  for (let i = 0; i < 140; i++) ws.send(new Uint8Array(100)); // with the connect and handshake, about 8 units, over 80% of 10
  ws.close();
  await closed;
  await Bun.sleep(300);

  const h = await usage(heavy), l = await usage(light);
  expect(h.busy).toBe(true);
  expect(h.refused).toContain("more than your share");
  expect(l.refused).toBeNull();
  const r = await fetch(`${BASE}/v1/relay?t=${hex(16)}`, { headers: { upgrade: "websocket", authorization: `Bearer ${heavy}` } });
  expect(r.status).toBe(429);
});
