// Proves the directory contract (cfucli prp/000B04-phase2-protocol.md) against a running
// `wrangler dev --var DEV_AUTH:1` on 127.0.0.1:8787.  Run:  bun test test/directory.test.ts
import { describe, expect, test } from "bun:test";

const BASE = process.env.RELAY_URL ?? "http://127.0.0.1:8787";
const WS_BASE = BASE.replace(/^http/, "ws");
const tag = Math.random().toString(36).slice(2, 8);

type Me = { token: string; email: string; machineId: string; ws: WebSocket; events: any[]; call: (op: string, a?: any) => Promise<any> };

async function signIn(email: string, machine: string): Promise<Me> {
  const start = await (await fetch(`${BASE}/v1/auth/start`, { method: "POST", body: JSON.stringify({ email, machine }) })).json() as any;
  const pending = await fetch(`${BASE}/v1/auth/poll`, { method: "POST", body: JSON.stringify(start) });
  expect(pending.status).toBe(202);
  const page = await fetch(start.url);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain(machine);
  expect((await fetch(`${BASE}/v1/auth/dev?n=${start.nonce}&email=${encodeURIComponent(email)}`)).status).toBe(200);
  const wrong = await fetch(`${BASE}/v1/auth/poll`, { method: "POST", body: JSON.stringify({ nonce: start.nonce, secret: "x" }) });
  expect(wrong.status).toBe(410);
  const done = await (await fetch(`${BASE}/v1/auth/poll`, { method: "POST", body: JSON.stringify(start) })).json() as any;
  expect(done.email).toBe(email);
  const again = await fetch(`${BASE}/v1/auth/poll`, { method: "POST", body: JSON.stringify(start) });
  expect(again.status).toBe(410); // handed out once
  return open(done.token, email, done.machineId);
}

async function open(token: string, email: string, machineId: string): Promise<Me> {
  // bun's WebSocket accepts headers as a non-standard option
  const ws = new WebSocket(`${WS_BASE}/v1/me`, { headers: { authorization: `Bearer ${token}` } } as any);
  const events: any[] = [];
  const waiting = new Map<number, (v: any) => void>();
  let r = 0;
  ws.onmessage = (m) => {
    if (m.data === "pong") return events.push("pong");
    const msg = JSON.parse(String(m.data));
    if (msg.ev) events.push(msg);
    else waiting.get(msg.r)?.(msg);
  };
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  const call = (op: string, a: any = {}) => new Promise<any>((ok) => { const id = ++r; waiting.set(id, ok); ws.send(JSON.stringify({ r: id, op, ...a })); });
  return { token, email, machineId, ws, events, call };
}

const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  return f();
};

describe("directory", () => {
  let a1: Me, a2: Me, b: Me, c: Me;
  const ea = `a-${tag}@example.org`, eb = `b-${tag}@example.org`, ec = `c-${tag}@example.org`;
  let code = "";

  test("health says protocol 2", async () => {
    expect(await (await fetch(`${BASE}/health`)).json()).toEqual({ ok: true, service: "cfucli-relay", protocol: 2 });
  });

  test("no token, no socket", async () => {
    expect((await fetch(`${BASE}/v1/me`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
  });

  test("sign in: two machines of A, one of B, one of C", async () => {
    a1 = await signIn(ea, "a-office");
    a2 = await signIn(ea, "a-laptop");
    b = await signIn(eb, "b-pc");
    c = await signIn(ec, "c-pc");
    const w = await a1.call("whoami");
    expect(w).toMatchObject({ ok: true, email: ea, machine: "a-office" });
  });

  test("auto ping/pong", async () => {
    a1.ws.send("ping");
    expect(await until(() => a1.events.includes("pong"))).toBe(true);
  });

  test("group, invite, join", async () => {
    const g = await a1.call("groupCreate", { name: `team-${tag}` });
    expect(g.ok).toBe(true);
    const inv = await a1.call("invite", { group: `team-${tag}` });
    expect(inv.code).toMatch(/^[0-9A-Z]{3}-[0-9A-Z]{3}$/);
    code = inv.code;
    expect((await b.call("join", { code: code.toLowerCase() })).group.name).toBe(`team-${tag}`);
    expect((await c.call("join", { code })).error).toContain("no such invite"); // single use
    const groups = await b.call("groups");
    expect(groups.groups[0]).toMatchObject({ name: `team-${tag}`, owner: false, members: 2, shared: true });
  });

  test("a2 is not shared until it says so", async () => {
    expect((await a2.call("groups")).groups[0].shared).toBe(false);
    expect((await a2.call("share", { group: `team-${tag}`, on: true })).shared).toBe(true);
  });

  test("online shows people, never machines; C sees nobody", async () => {
    const p = await b.call("online");
    expect(p.people).toEqual([{ email: ea, online: true, groups: [`team-${tag}`] }]);
    expect((await c.call("online")).people).toEqual([]);
    const m = await a1.call("members", { group: `team-${tag}` });
    expect(m.members.find((x: any) => x.email === eb)).toMatchObject({ online: true, you: false, owner: false });
  });

  test("C cannot ask A: no common group", async () => {
    expect((await c.call("request", { to: ea })).error).toContain("not in any group");
  });

  test("B asks A: both machines ring, first answer wins, the other is told", async () => {
    const q = await b.call("request", { to: ea });
    expect(q).toMatchObject({ ok: true, rang: 2 });
    expect(await until(() => a1.events.some((e) => e.ev === "request") && a2.events.some((e) => e.ev === "request"))).toBe(true);
    expect(a1.events.find((e) => e.ev === "request")).toMatchObject({ requestId: q.requestId, from: eb });
    expect((await a2.call("requests")).requests.map((r: any) => r.requestId)).toEqual([q.requestId]);
    const ok = await a2.call("answer", { requestId: q.requestId, accept: true, sessionId: "123456789", password: "pw", relay: BASE });
    expect(ok.ok).toBe(true);
    expect(await until(() => b.events.some((e) => e.ev === "reply"))).toBe(true);
    expect(b.events.find((e) => e.ev === "reply")).toMatchObject({ accepted: true, sessionId: "123456789", password: "pw", relay: BASE });
    expect(await until(() => a1.events.some((e) => e.ev === "requestClosed"))).toBe(true);
    expect((await a1.call("answer", { requestId: q.requestId, accept: true, sessionId: "1", password: "x" })).error).toContain("already answered");
  });

  test("decline reaches the requester with the reason", async () => {
    const q = await b.call("request", { to: ea });
    await a1.call("answer", { requestId: q.requestId, accept: false, reason: "busy" });
    expect(await until(() => b.events.some((e) => e.ev === "reply" && e.requestId === q.requestId))).toBe(true);
    expect(b.events.find((e) => e.requestId === q.requestId && e.ev === "reply")).toMatchObject({ accepted: false, reason: "busy" });
  });

  test("offline person: nothing to ring", async () => {
    a1.ws.close();
    a2.ws.close();
    await Bun.sleep(300);
    expect((await b.call("online")).people[0].online).toBe(false);
    expect((await b.call("request", { to: ea })).error).toContain("not online");
  });

  test("owner leaves: ownership passes on", async () => {
    a1 = await open(a1.token, ea, a1.machineId);
    expect((await a1.call("leave", { group: `team-${tag}` })).left).toBe(true);
    expect((await b.call("groups")).groups[0]).toMatchObject({ owner: true, members: 1 });
  });

  test("sign out kills the token; delete account removes the user", async () => {
    await a1.call("signOut");
    expect((await fetch(`${BASE}/v1/me`, { headers: { authorization: `Bearer ${a1.token}` } })).status).toBe(401);
    expect((await b.call("deleteAccount")).deleted).toBe(true);
    expect((await fetch(`${BASE}/v1/me`, { headers: { authorization: `Bearer ${b.token}` } })).status).toBe(401);
    c.ws.close();
  });
});
