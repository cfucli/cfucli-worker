import { DurableObject } from "cloudflare:workers";
import { json, type Env } from "./util";
import { authRoute } from "./auth";
import { driveRoute } from "./drive";
import { initQuotaTables, quotaRoute } from "./quota";

/**
 * Who is who, and who may ask whom. One instance, named "singleton". The contract is
 * prp/000B04-phase2-protocol.md in the cfucli workspace.
 *
 * Kept to the minimum the PRP allows: users (email), machines (name, token hash), groups,
 * memberships, which machine is shared into which group, invite codes, and connect requests for the
 * two minutes they are open. No IP addresses, no record of who connected to whom.
 *
 * Presence is not stored at all: a person is online when one of their machines holds a socket here.
 * Sockets use the hibernation API, so a connected but quiet machine costs nothing.
 */

type Att = { machineId: string; userId: string };
type Row = Record<string, SqlStorageValue>;

const REQUEST_TTL_MS = 2 * 60_000;
const INVITE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export class DirectoryDO extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, sub TEXT UNIQUE NOT NULL, email TEXT NOT NULL,
        created INTEGER NOT NULL, last_signin INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL,
        created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS members (group_id TEXT NOT NULL, user_id TEXT NOT NULL, joined INTEGER NOT NULL,
        PRIMARY KEY (group_id, user_id));
      CREATE TABLE IF NOT EXISTS shared (group_id TEXT NOT NULL, machine_id TEXT NOT NULL,
        PRIMARY KEY (group_id, machine_id));
      CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, group_id TEXT NOT NULL, by_user TEXT NOT NULL,
        expires INTEGER NOT NULL, uses_left INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auth (nonce TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, email_hint TEXT,
        machine TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, from_machine TEXT NOT NULL, from_user TEXT NOT NULL,
        to_user TEXT NOT NULL, rang TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS replies (request_id TEXT PRIMARY KEY, to_machine TEXT NOT NULL, body TEXT NOT NULL,
        created INTEGER NOT NULL);
    `);
    for (const col of ["kind TEXT", "pubkey TEXT"]) {
      try {
        this.sql.exec(`ALTER TABLE auth ADD COLUMN ${col}`);
      } catch {
        // already there
      }
    }
    try {
      this.sql.exec("ALTER TABLE users ADD COLUMN picture TEXT");
    } catch {
      // already there
    }
    initQuotaTables(this.sql);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  get vars(): Env {
    return this.env;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/v1/me") return this.accept(request);
    if (path.startsWith("/v1/relay/") || path.startsWith("/internal/relay/")) return quotaRoute(this, request, path);
    if (path.startsWith("/v1/drive/")) return driveRoute(this, request, path);
    return authRoute(this, request, path);
  }

  // ---- the directory socket ------------------------------------------------------------------

  async accept(request: Request): Promise<Response> {
    const m = await this.machineFor(request);
    if (!m) return json({ error: "not signed in, or this machine was signed out - run: cfucli login" }, 401);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "expected a websocket upgrade" }, 426);
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [`m:${m.id}`, `u:${m.user_id}`]);
    server.serializeAttachment({ machineId: m.id as string, userId: m.user_id as string } satisfies Att);
    this.sql.exec("UPDATE machines SET last_seen = ? WHERE id = ?", Date.now(), m.id);
    return new Response(null, { status: 101, webSocket: client });
  }

  async machineFor(request: Request): Promise<Row | undefined> {
    const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) return undefined;
    return this.one("SELECT * FROM machines WHERE token_hash = ?", await sha256(token));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let req: any;
    try {
      req = JSON.parse(message);
    } catch {
      return;
    }
    const r = req?.r;
    const att = ws.deserializeAttachment() as Att;
    try {
      const out = this.op(ws, att, String(req.op ?? ""), req);
      ws.send(JSON.stringify({ r, ok: true, ...out }));
      if (req.op === "signOut" || req.op === "deleteAccount") ws.close(1000, req.op === "signOut" ? "signed out" : "account deleted");
    } catch (e) {
      ws.send(JSON.stringify({ r, ok: false, error: e instanceof Error ? e.message : String(e) }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {
      // already closed
    }
  }

  op(ws: WebSocket, me: Att, op: string, a: any): Record<string, unknown> {
    switch (op) {
      case "ping":
        return { pong: true };
      case "whoami": {
        const m = this.one("SELECT m.name, u.email FROM machines m JOIN users u ON u.id = m.user_id WHERE m.id = ?", me.machineId);
        if (!m) throw new Error("this machine is signed out");
        return { userId: me.userId, email: m.email, machineId: me.machineId, machine: m.name };
      }
      case "groupCreate": {
        const name = text(a.name, "name", 64);
        const id = randomId();
        const now = Date.now();
        this.sql.exec("INSERT INTO groups (id, name, owner_id, created) VALUES (?, ?, ?, ?)", id, name, me.userId, now);
        this.sql.exec("INSERT INTO members (group_id, user_id, joined) VALUES (?, ?, ?)", id, me.userId, now);
        this.sql.exec("INSERT INTO shared (group_id, machine_id) VALUES (?, ?)", id, me.machineId);
        return { group: { id, name } };
      }
      case "groups":
        return {
          groups: this.all(
            `SELECT g.id, g.name, g.owner_id = ? AS owner,
               (SELECT COUNT(*) FROM members x WHERE x.group_id = g.id) AS members,
               EXISTS (SELECT 1 FROM shared s WHERE s.group_id = g.id AND s.machine_id = ?) AS shared
             FROM groups g JOIN members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY g.name`,
            me.userId, me.machineId, me.userId,
          ).map((g) => ({ ...g, owner: !!g.owner, shared: !!g.shared })),
        };
      case "invite": {
        const g = this.memberGroup(me, a.group);
        const hours = Math.min(Math.max(Number(a.hours ?? 24), 1), 24 * 30);
        const uses = Math.max(Math.floor(Number(a.uses ?? 1)), 0);
        const code = inviteCode();
        const expiresAt = Date.now() + hours * 3_600_000;
        this.sql.exec("INSERT INTO invites (code, group_id, by_user, expires, uses_left) VALUES (?, ?, ?, ?, ?)",
          code, g.id, me.userId, expiresAt, uses === 0 ? -1 : uses);
        return { code: `${code.slice(0, 3)}-${code.slice(3)}`, expiresAt, group: g.name };
      }
      case "join": {
        const code = String(a.code ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
        this.sql.exec("DELETE FROM invites WHERE expires < ?", Date.now());
        const inv = this.one("SELECT * FROM invites WHERE code = ?", code);
        if (!inv) throw new Error("no such invite code, or it has expired");
        const g = this.one("SELECT id, name FROM groups WHERE id = ?", inv.group_id)!;
        if (!g) throw new Error("that group no longer exists");
        if (inv.uses_left === 1) this.sql.exec("DELETE FROM invites WHERE code = ?", code);
        else if ((inv.uses_left as number) > 1) this.sql.exec("UPDATE invites SET uses_left = uses_left - 1 WHERE code = ?", code);
        this.sql.exec("INSERT OR IGNORE INTO members (group_id, user_id, joined) VALUES (?, ?, ?)", g.id, me.userId, Date.now());
        this.sql.exec("INSERT OR IGNORE INTO shared (group_id, machine_id) VALUES (?, ?)", g.id, me.machineId);
        return { group: { id: g.id, name: g.name } };
      }
      case "share": {
        const g = this.memberGroup(me, a.group);
        if (a.on === false) this.sql.exec("DELETE FROM shared WHERE group_id = ? AND machine_id = ?", g.id, me.machineId);
        else this.sql.exec("INSERT OR IGNORE INTO shared (group_id, machine_id) VALUES (?, ?)", g.id, me.machineId);
        return { shared: a.on !== false, group: g.name };
      }
      case "leave": {
        const g = this.memberGroup(me, a.group);
        this.leave(me.userId, g.id as string);
        return { left: true, group: g.name };
      }
      case "members": {
        const g = this.memberGroup(me, a.group);
        const live = this.liveMachines();
        const rows = this.all(
          `SELECT u.id, u.email, g.owner_id = u.id AS owner FROM members m JOIN users u ON u.id = m.user_id
           JOIN groups g ON g.id = m.group_id WHERE m.group_id = ? ORDER BY u.email`, g.id);
        return {
          group: g.name,
          members: rows.map((u) => ({
            email: u.email, owner: !!u.owner, you: u.id === me.userId,
            online: this.sharedMachines(u.id as string, [g.id as string]).some((x) => live.has(x)),
          })),
        };
      }
      case "online":
        return { people: this.online(me) };
      case "request":
        return this.request(me, String(a.to ?? "").trim().toLowerCase());
      case "requests":
        this.expireRequests();
        return {
          requests: this.all(
            `SELECT r.id AS requestId, u.email AS "from", r.created AS at, r.rang FROM requests r
             JOIN users u ON u.id = r.from_user WHERE r.to_user = ? ORDER BY r.created`, me.userId,
          ).filter((r) => JSON.parse(r.rang as string).includes(me.machineId))
            .map(({ rang, ...r }) => r),
        };
      case "answer":
        return this.answer(me, a);
      case "reply": {
        this.expireRequests();
        const r = this.one("SELECT body FROM replies WHERE request_id = ? AND to_machine = ?", String(a.requestId ?? ""), me.machineId);
        return { reply: r ? JSON.parse(r.body as string) : null };
      }
      case "signOut":
        this.dropMachine(me.machineId);
        return { signedOut: true };
      case "deleteAccount":
        this.deleteUser(me.userId, ws);
        return { deleted: true };
      default:
        throw new Error(`unknown op: ${op}`);
    }
  }

  // ---- presence and requests -----------------------------------------------------------------

  liveMachines(): Set<string> {
    const s = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Att | null;
      if (a?.machineId) s.add(a.machineId);
    }
    return s;
  }

  /** Machines of {@code userId} shared into any of {@code groupIds}. */
  sharedMachines(userId: string, groupIds: string[]): string[] {
    if (groupIds.length === 0) return [];
    return this.all(
      `SELECT DISTINCT s.machine_id FROM shared s JOIN machines m ON m.id = s.machine_id
       WHERE m.user_id = ? AND s.group_id IN (${groupIds.map(() => "?").join(",")})`, userId, ...groupIds,
    ).map((r) => r.machine_id as string);
  }

  myGroups(userId: string): string[] {
    return this.all("SELECT group_id FROM members WHERE user_id = ?", userId).map((r) => r.group_id as string);
  }

  online(me: Att) {
    const mine = this.myGroups(me.userId);
    if (mine.length === 0) return [];
    const live = this.liveMachines();
    const rows = this.all(
      `SELECT u.id, u.email, g.id AS gid, g.name FROM members m JOIN users u ON u.id = m.user_id
       JOIN groups g ON g.id = m.group_id WHERE m.group_id IN (${mine.map(() => "?").join(",")}) AND u.id != ?`,
      ...mine, me.userId,
    );
    const people = new Map<string, { email: string; groups: string[]; gids: string[] }>();
    for (const r of rows) {
      const p = people.get(r.id as string) ?? { email: r.email as string, groups: [], gids: [] };
      p.groups.push(r.name as string);
      p.gids.push(r.gid as string);
      people.set(r.id as string, p);
    }
    return [...people.entries()]
      .map(([id, p]) => ({ email: p.email, online: this.sharedMachines(id, p.gids).some((x) => live.has(x)), groups: p.groups.sort() }))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.email.localeCompare(b.email));
  }

  request(me: Att, to: string): Record<string, unknown> {
    if (!to) throw new Error("request needs the email of the person to ask");
    const target = this.one("SELECT id, email FROM users WHERE email = ?", to);
    const common = target ? this.myGroups(me.userId).filter((g) => this.myGroups(target.id as string).includes(g)) : [];
    if (!target || common.length === 0) throw new Error(`${to} is not in any group you are in`);
    const live = this.liveMachines();
    const rang = this.sharedMachines(target.id as string, common).filter((m) => live.has(m) && m !== me.machineId);
    if (rang.length === 0) throw new Error(`${to} is not online right now`);
    this.expireRequests();
    const id = randomId();
    const at = Date.now();
    this.sql.exec("INSERT INTO requests (id, from_machine, from_user, to_user, rang, created) VALUES (?, ?, ?, ?, ?, ?)",
      id, me.machineId, me.userId, target.id, JSON.stringify(rang), at);
    const from = this.one("SELECT email FROM users WHERE id = ?", me.userId)!.email;
    for (const m of rang) this.push(m, { ev: "request", requestId: id, from, at });
    return { requestId: id, rang: rang.length };
  }

  answer(me: Att, a: any): Record<string, unknown> {
    this.expireRequests();
    const req = this.one("SELECT * FROM requests WHERE id = ?", String(a.requestId ?? ""));
    if (!req) throw new Error("that request was already answered, withdrawn or has expired");
    const rang = JSON.parse(req.rang as string) as string[];
    if (req.to_user !== me.userId || !rang.includes(me.machineId)) throw new Error("that request was not sent to this machine");
    this.sql.exec("DELETE FROM requests WHERE id = ?", req.id);
    const accepted = a.accept === true;
    const reply: Record<string, unknown> = { ev: "reply", requestId: req.id, accepted };
    if (a.reason) reply.reason = String(a.reason).slice(0, 200);
    if (accepted) {
      reply.sessionId = text(a.sessionId, "sessionId", 64);
      reply.password = text(a.password, "password", 128);
      if (a.relay) reply.relay = String(a.relay).slice(0, 256);
    }
    // kept until it expires, so a requester whose socket dropped just then can still fetch it
    this.sql.exec("INSERT OR REPLACE INTO replies (request_id, to_machine, body, created) VALUES (?, ?, ?, ?)",
      req.id, req.from_machine, JSON.stringify(reply), Date.now());
    this.push(req.from_machine as string, reply);
    for (const m of rang) if (m !== me.machineId) {
      this.push(m, { ev: "requestClosed", requestId: req.id, reason: accepted ? "answered on another machine" : "declined on another machine" });
    }
    return { answered: true };
  }

  expireRequests() {
    const cutoff = Date.now() - REQUEST_TTL_MS;
    for (const r of this.all("SELECT id, rang FROM requests WHERE created < ?", cutoff)) {
      for (const m of JSON.parse(r.rang as string)) this.push(m, { ev: "requestClosed", requestId: r.id, reason: "expired" });
    }
    this.sql.exec("DELETE FROM requests WHERE created < ?", cutoff);
    this.sql.exec("DELETE FROM replies WHERE created < ?", cutoff);
  }

  push(machineId: string, msg: unknown) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets(`m:${machineId}`)) {
      try {
        ws.send(text);
      } catch {
        // gone; its close handler tidies up
      }
    }
  }

  // ---- membership and deletion ---------------------------------------------------------------

  memberGroup(me: Att, ref: unknown): Row {
    const r = String(ref ?? "").trim();
    if (!r) throw new Error("which group? give its name or id");
    const hits = this.all(
      `SELECT g.id, g.name, g.owner_id FROM groups g JOIN members m ON m.group_id = g.id
       WHERE m.user_id = ? AND (g.id = ? OR lower(g.name) = lower(?))`, me.userId, r, r);
    if (hits.length === 0) throw new Error(`you are not in a group called ${r}`);
    if (hits.length > 1) throw new Error(`more than one of your groups is called ${r} - use its id`);
    return hits[0];
  }

  leave(userId: string, groupId: string) {
    this.sql.exec("DELETE FROM members WHERE group_id = ? AND user_id = ?", groupId, userId);
    this.sql.exec("DELETE FROM shared WHERE group_id = ? AND machine_id IN (SELECT id FROM machines WHERE user_id = ?)", groupId, userId);
    const next = this.one("SELECT user_id FROM members WHERE group_id = ? ORDER BY joined LIMIT 1", groupId);
    if (!next) {
      this.sql.exec("DELETE FROM groups WHERE id = ?", groupId);
      this.sql.exec("DELETE FROM invites WHERE group_id = ?", groupId);
      this.sql.exec("DELETE FROM shared WHERE group_id = ?", groupId);
    } else {
      this.sql.exec("UPDATE groups SET owner_id = ? WHERE id = ? AND owner_id = ?", next.user_id, groupId, userId);
    }
  }

  dropMachine(machineId: string) {
    this.sql.exec("DELETE FROM shared WHERE machine_id = ?", machineId);
    this.sql.exec("DELETE FROM machines WHERE id = ?", machineId);
  }

  deleteUser(userId: string, except?: WebSocket) {
    for (const g of this.myGroups(userId)) this.leave(userId, g);
    const machines = this.all("SELECT id FROM machines WHERE user_id = ?", userId).map((r) => r.id as string);
    for (const m of machines) this.dropMachine(m);
    this.sql.exec("DELETE FROM invites WHERE by_user = ?", userId);
    this.sql.exec("DELETE FROM requests WHERE from_user = ? OR to_user = ?", userId, userId);
    this.sql.exec("DELETE FROM users WHERE id = ?", userId);
    for (const ws of this.ctx.getWebSockets(`u:${userId}`)) if (ws !== except) ws.close(1000, "account deleted");
  }

  // ---- small helpers -------------------------------------------------------------------------

  one(q: string, ...args: SqlStorageValue[]): Row | undefined {
    return this.sql.exec(q, ...args).toArray()[0] as Row | undefined;
  }

  all(q: string, ...args: SqlStorageValue[]): Row[] {
    return this.sql.exec(q, ...args).toArray() as Row[];
  }
}

export function randomId(bytes = 12): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function b64url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

function inviteCode(): string {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return [...b].map((x) => INVITE_ALPHABET[x % INVITE_ALPHABET.length]).join("");
}

function text(v: unknown, name: string, max: number): string {
  const s = String(v ?? "").trim();
  if (!s) throw new Error(`${name} is required`);
  if (s.length > max) throw new Error(`${name} is longer than ${max} characters`);
  return s;
}
