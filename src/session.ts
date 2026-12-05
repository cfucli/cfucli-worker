import { DurableObject } from "cloudflare:workers";
import type { Env } from "./util";

/**
 * One instance per session id. Speaks the session ops of the wire contract (prp 11-prp.02):
 * append-only streams, a meta hash, and housekeeping, over one WebSocket per client.
 *
 * Everything here is shaped by the free plan; read the README's "Server behaviour" list before
 * "simplifying" any of it:
 *
 *   - Hibernation API only, so an idle connected session costs no billed duration.
 *   - Streams live in memory. A live session reads and trims within milliseconds, so a healthy
 *     session writes nothing to storage. Only entries that sit unconsumed are spilled to SQLite,
 *     and a pending spill timer is what keeps the object awake until they are safe.
 *   - Parked reads and heartbeats live in the socket attachment, which survives hibernation.
 *   - The heartbeat is never written to storage on its own; it would be thousands of rows a day.
 *   - Nothing expires while a socket is connected; ten minutes after the last one leaves, an alarm
 *     deletes everything.
 *
 * Payloads are opaque base64 ciphertext. This class never decodes, inspects or logs them.
 */

type Id = { ms: number; seq: number };
type Entry = Id & { payload: string; at: number }; // at: when it arrived, for the spill decision
type Wait = { r: number; from: string; count: number };
// userId: the signed-in person this socket is metered to ("" when an own relay's key admitted it: unmetered).
// bytes/msgs: traffic not yet charged; a connect counts as 20 messages, one billed request.
type Attachment = { sid: string; waits: Record<string, Wait>; beats: Record<string, string>; userId: string; bytes: number; msgs: number };
type Rec = { id: string; payload: string };

const BEAT = "beat";
const CHARGE_EVERY_MSGS = 200, CHARGE_EVERY_BYTES = 1024 * 1024; // how often traffic is charged to the person
const CLOSE_QUOTA = 4003; // the same close code the relay uses when an allowance is used up
const SPILL_AFTER_MS = 5_000; // how long after an append the spill check runs
const SPILL_AGE_MS = 4_000; // entries at least this old at that point go to storage
const EXPIRE_AFTER_MS = 10 * 60_000; // after the last socket leaves
const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_COUNT = 100;

const ZERO: Id = { ms: 0, seq: 0 };

export class SessionDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private mem = new Map<string, Entry[]>(); // stream -> entries not yet spilled, oldest first
  private spilled = new Map<string, number>(); // stream -> rows in the spill table
  private last = new Map<string, Id>(); // stream -> newest id handed out in this life
  private acked = new Map<string, Id>(); // stream -> furthest a reader has asked to read from: it holds all up to there
  private meta = new Map<string, Record<string, string> | null>(); // persisted hashes, cached
  private beatMem = new Map<string, string>(); // key -> newest beat seen in this life
  private spillTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.init();
  }

  private init(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS spill (
        stream  TEXT NOT NULL,
        ms      INTEGER NOT NULL,
        seq     INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (stream, ms, seq)
      );
      CREATE TABLE IF NOT EXISTS meta (
        key    TEXT PRIMARY KEY,
        fields TEXT NOT NULL
      );
    `);
    for (const row of this.sql.exec("SELECT stream, COUNT(*) AS n FROM spill GROUP BY stream")) {
      this.spilled.set(row.stream as string, row.n as number);
    }
  }

  // ---- connection lifecycle -----------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    this.bill("fetch");
    const sid = new URL(request.url).pathname.split("/").pop() ?? "";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const userId = request.headers.get("x-cfucli-user") ?? "";
    server.serializeAttachment({ sid, waits: {}, beats: {}, userId, bytes: 0, msgs: 20 } satisfies Attachment);
    // Someone is here again, so the session is not abandoned.
    this.bill("alarmop");
    await this.ctx.storage.deleteAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
    await this.leave(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.leave(ws);
  }

  private async leave(ws: WebSocket): Promise<void> {
    await this.charge(ws);
    // A heartbeat that lived only in this socket's attachment would vanish with it, and the other
    // side would then see a stale beat until the next one. Persist it: one row per departure.
    const att = this.att(ws);
    for (const [key, beat] of Object.entries(att.beats)) {
      const cur = this.loadMeta(key) ?? {};
      if (!cur[BEAT] || Number(beat) > Number(cur[BEAT])) this.storeMeta(key, { ...cur, [BEAT]: beat });
    }
    const others = this.ctx.getWebSockets().filter((w) => w !== ws);
    if (others.length === 0) {
      this.bill("alarmop");
      await this.ctx.storage.setAlarm(Date.now() + EXPIRE_AFTER_MS);
    }
  }

  async alarm(): Promise<void> {
    this.bill("alarm");
    if (this.ctx.getWebSockets().length > 0) return;
    if (this.spillTimer) clearTimeout(this.spillTimer);
    this.spillTimer = null;
    await this.ctx.storage.deleteAll();
    this.mem.clear();
    this.spilled.clear();
    this.last.clear();
    this.acked.clear();
    this.meta.clear();
    this.beatMem.clear();
    this.init(); // deleteAll drops the tables too
  }

  // ---- messages -----------------------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.bill("msg");
    let req: any;
    try {
      if (typeof message !== "string") throw new Error("expected a text frame");
      req = JSON.parse(message);
    } catch (e) {
      ws.send(JSON.stringify({ r: null, ok: false, error: `bad request: ${(e as Error).message}` }));
      return;
    }
    const r = req?.r ?? null;
    const a = this.att(ws);
    a.msgs += 1;
    if (req?.op === "append" && typeof req.payload === "string") a.bytes += Math.floor((req.payload.length * 3) / 4);
    ws.serializeAttachment(a);
    try {
      const result = this.handle(ws, req);
      if (result !== null) ws.send(JSON.stringify({ r, ok: true, ...result }));
    } catch (e) {
      ws.send(JSON.stringify({ r, ok: false, error: (e as Error).message }));
    }
    if (a.msgs >= CHARGE_EVERY_MSGS || a.bytes >= CHARGE_EVERY_BYTES) await this.charge(ws);
  }

  /** Sends this socket's uncharged traffic to its person's relay account (the user decided on
   *  2026-12-05 that session traffic counts like any other relay traffic). When the account says
   *  stop, that person's sockets here close with the reason. An own relay's key meters nobody. */
  private async charge(ws: WebSocket): Promise<void> {
    const a = this.att(ws);
    if (!a.userId || (a.bytes === 0 && a.msgs === 0)) return;
    const body = { userId: a.userId, bytes: a.bytes, units: a.msgs / 20 };
    a.bytes = 0;
    a.msgs = 0;
    try {
      ws.serializeAttachment(a);
    } catch {
      // closed already; the count still goes out below
    }
    const r = await this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("singleton"))
      .fetch("https://directory/internal/relay/account", { method: "POST", body: JSON.stringify(body) });
    const { stop } = (await r.json()) as { stop: string | null };
    if (!stop) return;
    for (const w of this.ctx.getWebSockets()) {
      if (this.att(w).userId !== a.userId) continue;
      try {
        w.close(CLOSE_QUOTA, stop.slice(0, 120));
      } catch {
        // already closed
      }
    }
  }

  /** Returns the result fields, or null when the request was parked and is answered later. */
  private handle(ws: WebSocket, req: any): Record<string, unknown> | null {
    const att = this.att(ws);
    switch (req.op) {
      case "ping":
        return { pong: true };
      case "append":
        return { id: this.append(this.key(att, req.stream), str(req.payload, "payload"), Number(req.maxLen) || 0) };
      case "read":
        return this.read(ws, att, req);
      case "lastId":
        return { id: fmt(this.newest(this.key(att, req.stream))) };
      case "trim":
        return { trimmed: this.trim(this.key(att, req.stream), parseId(req.minId)) };
      case "putMeta":
        this.putMeta(ws, att, this.key(att, req.key), req.fields);
        return { stored: true };
      case "getMeta":
        return { fields: this.getMeta(this.key(att, req.key)) };
      case "touch":
        this.key(att, req.key); // expiry is by alarm; accepted and otherwise ignored
        return {};
      case "ttl":
        return { ttl: this.exists(this.key(att, req.key)) ? -1 : -2 };
      case "delete": {
        if (!Array.isArray(req.keys)) throw new Error("keys must be an array");
        const keys = req.keys.map((k: unknown) => this.key(att, k));
        return { deleted: keys.filter((k: string) => this.del(k)).length };
      }
      default:
        throw new Error(`unknown op: ${req.op}`);
    }
  }

  /** A session socket may touch only its own session's keys (see Channels.java). */
  private key(att: Attachment, key: unknown): string {
    const k = str(key, "key");
    const m = k.match(/^ucli:(?:s:([^:]+)|[xn]:([^:]+):[A-Za-z0-9_-]+)$/);
    if (!m || (m[1] ?? m[2]) !== att.sid) throw new Error(`key outside this session: ${k}`);
    return k;
  }

  // ---- streams ------------------------------------------------------------------------------

  private append(stream: string, payload: string, maxLen: number): string {
    const id = this.nextId(stream);
    const arr = this.mem.get(stream) ?? [];
    arr.push({ ...id, payload, at: Date.now() });
    this.mem.set(stream, arr);

    if (maxLen > 0) {
      let excess = (this.spilled.get(stream) ?? 0) + arr.length - maxLen;
      if (excess > 0) {
        const fromSpill = Math.min(excess, this.spilled.get(stream) ?? 0);
        if (fromSpill > 0) {
          this.w(
            "DELETE FROM spill WHERE rowid IN (SELECT rowid FROM spill WHERE stream = ? ORDER BY ms, seq LIMIT ?)",
            stream,
            fromSpill
          );
          this.setSpilled(stream, (this.spilled.get(stream) ?? 0) - fromSpill);
          excess -= fromSpill;
        }
        if (excess > 0) arr.splice(0, excess);
      }
    }

    if (!this.spillTimer) this.spillTimer = setTimeout(() => this.spill(), SPILL_AFTER_MS);
    this.wake(stream);
    return fmt(id);
  }

  // Ids are time based, so they stay increasing even when this object has hibernated and lost
  // `last`; the spill table is consulted once in case its newest row is ahead of the clock.
  private nextId(stream: string): Id {
    let prev = this.last.get(stream);
    if (!prev) prev = this.newestSpilled(stream) ?? ZERO;
    const now = Date.now();
    const id = now > prev.ms ? { ms: now, seq: 0 } : { ms: prev.ms, seq: prev.seq + 1 };
    this.last.set(stream, id);
    return id;
  }

  private read(ws: WebSocket, att: Attachment, req: any): Record<string, unknown> | null {
    const stream = this.key(att, req.stream);
    const from = String(req.from ?? "0-0");
    parseId(from); // validate now rather than when a parked read is answered
    const count = Math.max(1, Number(req.count) || DEFAULT_COUNT);
    delete att.waits[stream]; // a new read on a stream replaces the parked one
    const fromId = parseId(from);
    const seen = this.acked.get(stream);
    // only the follower (a waiting read) acknowledges; a sender checking its own append peeks with no wait
    if (Number(req.blockMs) > 0 && (!seen || after(fromId, seen))) this.acked.set(stream, fromId);

    const records = this.collect(stream, parseId(from), count);
    if (records.length > 0 || !(Number(req.blockMs) > 0)) {
      ws.serializeAttachment(att);
      return { records };
    }
    // Park it. No timer: timers stop hibernation. The client gives up after blockMs by itself.
    att.waits[stream] = { r: req.r, from, count };
    ws.serializeAttachment(att);
    return null;
  }

  /** Answer every parked read on this stream, on any socket. */
  private wake(stream: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.att(ws);
      const w = att.waits[stream];
      if (!w) continue;
      const records = this.collect(stream, parseId(w.from), w.count);
      if (records.length === 0) continue;
      delete att.waits[stream];
      ws.serializeAttachment(att);
      try {
        ws.send(JSON.stringify({ r: w.r, ok: true, records }));
      } catch {
        /* its close handler runs */
      }
    }
  }

  /** Entries after `from`, oldest first: spilled rows (always older) then memory. */
  private collect(stream: string, from: Id, count: number): Rec[] {
    const out: Rec[] = [];
    let size = 0;
    const add = (ms: number, seq: number, payload: string): boolean => {
      const id = `${ms}-${seq}`;
      const sz = id.length + payload.length + 32;
      if (out.length > 0 && size + sz > MAX_RESPONSE_BYTES) return false;
      out.push({ id, payload });
      size += sz;
      return out.length < count;
    };

    if ((this.spilled.get(stream) ?? 0) > 0) {
      const rows = this.sql.exec(
        "SELECT ms, seq, payload FROM spill WHERE stream = ? AND (ms > ? OR (ms = ? AND seq > ?)) ORDER BY ms, seq LIMIT ?",
        stream,
        from.ms,
        from.ms,
        from.seq,
        count
      );
      for (const row of rows) {
        if (!add(row.ms as number, row.seq as number, row.payload as string)) return out;
      }
    }
    for (const e of this.mem.get(stream) ?? []) {
      if (after(e, from) && !add(e.ms, e.seq, e.payload)) return out;
    }
    return out;
  }

  private newest(stream: string): Id {
    const arr = this.mem.get(stream);
    if (arr && arr.length > 0) return arr[arr.length - 1];
    return this.newestSpilled(stream) ?? ZERO;
  }

  private newestSpilled(stream: string): Id | null {
    if ((this.spilled.get(stream) ?? 0) === 0) return null;
    const row = this.sql
      .exec("SELECT ms, seq FROM spill WHERE stream = ? ORDER BY ms DESC, seq DESC LIMIT 1", stream)
      .toArray()[0];
    return row ? { ms: row.ms as number, seq: row.seq as number } : null;
  }

  private trim(stream: string, minId: Id): number {
    let n = 0;
    const arr = this.mem.get(stream);
    if (arr) {
      const keep = arr.filter((e) => after(e, minId));
      n += arr.length - keep.length;
      if (keep.length > 0) this.mem.set(stream, keep);
      else this.mem.delete(stream);
    }
    if ((this.spilled.get(stream) ?? 0) > 0) {
      const c = this.sql.exec(
        "DELETE FROM spill WHERE stream = ? AND (ms < ? OR (ms = ? AND seq <= ?))",
        stream,
        minId.ms,
        minId.ms,
        minId.seq
      );
      n += c.rowsWritten;
      this.setSpilled(stream, (this.spilled.get(stream) ?? 0) - c.rowsWritten);
    }
    return n;
  }

  /** Move entries that have sat unconsumed for a while into storage, then let the object sleep. */
  private spill(): void {
    this.spillTimer = null;
    const cutoff = Date.now() - SPILL_AGE_MS;
    let remaining = false;
    for (const [stream, arr] of this.mem) {
      let i = 0;
      let written = 0;
      const acked = this.acked.get(stream);
      while (i < arr.length && arr[i].at <= cutoff) {
        const e = arr[i++];
        // what the reader already holds is not worth a billed row write; it is only dropped
        if (acked && !after(e, acked)) continue;
        this.w("INSERT OR REPLACE INTO spill (stream, ms, seq, payload) VALUES (?, ?, ?, ?)", stream, e.ms, e.seq, e.payload);
        written++;
      }
      if (written > 0) this.setSpilled(stream, (this.spilled.get(stream) ?? 0) + written);
      if (i === arr.length) this.mem.delete(stream);
      else {
        this.mem.set(stream, arr.slice(i));
        remaining = true;
      }
    }
    // Anything still in memory is younger than the cutoff; check again so it is safe before sleep.
    if (remaining) this.spillTimer = setTimeout(() => this.spill(), SPILL_AFTER_MS);
  }

  private setSpilled(stream: string, n: number): void {
    if (n > 0) this.spilled.set(stream, n);
    else this.spilled.delete(stream);
  }

  // ---- meta ---------------------------------------------------------------------------------

  private putMeta(ws: WebSocket, att: Attachment, key: string, fields: unknown): void {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("fields must be an object");
    const given = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)]));
    const cur = this.loadMeta(key) ?? {};
    const changesMore = Object.entries(given).some(([k, v]) => k !== BEAT && cur[k] !== v);

    if (!changesMore) {
      // Heartbeat only: keep it off storage, in the writer's attachment and in memory.
      if (BEAT in given) {
        att.beats[key] = given[BEAT];
        ws.serializeAttachment(att);
        this.beatMem.set(key, given[BEAT]);
      }
      return;
    }
    const merged = { ...cur, ...given };
    const beat = this.newestBeat(key, merged[BEAT]);
    if (beat !== undefined) merged[BEAT] = beat;
    this.storeMeta(key, merged);
  }

  private getMeta(key: string): Record<string, string> {
    const cur = { ...(this.loadMeta(key) ?? {}) };
    const beat = this.newestBeat(key, cur[BEAT]);
    if (beat !== undefined) cur[BEAT] = beat;
    return cur;
  }

  /** The newest heartbeat from storage, memory and every live socket's attachment. */
  private newestBeat(key: string, stored: string | undefined): string | undefined {
    const all = [stored, this.beatMem.get(key), ...this.ctx.getWebSockets().map((w) => this.att(w).beats[key])];
    let best: string | undefined;
    for (const b of all) {
      if (b === undefined) continue;
      if (best === undefined || Number(b) > Number(best)) best = b;
    }
    return best;
  }

  private loadMeta(key: string): Record<string, string> | null {
    if (!this.meta.has(key)) {
      const row = this.sql.exec("SELECT fields FROM meta WHERE key = ?", key).toArray()[0];
      this.meta.set(key, row ? JSON.parse(row.fields as string) : null);
    }
    return this.meta.get(key) ?? null;
  }

  // A write, counted for the billing measurement (prp 000J) when DEV_AUTH is on.
  private w(query: string, ...args: SqlStorageValue[]): void {
    const c = this.sql.exec(query, ...args);
    c.toArray();
    this.bill("rows", c.rowsWritten);
  }

  // One log line per billable event, local dev only: counted from the wrangler log.
  private bill(kind: string, n = 1): void {
    if (this.env.DEV_AUTH && n > 0) console.log(`bill ${kind} ${n}`);
  }

  private storeMeta(key: string, fields: Record<string, string>): void {
    this.w("INSERT OR REPLACE INTO meta (key, fields) VALUES (?, ?)", key, JSON.stringify(fields));
    this.meta.set(key, fields);
  }

  // ---- housekeeping -------------------------------------------------------------------------

  private exists(key: string): boolean {
    return (
      this.loadMeta(key) !== null ||
      this.newestBeat(key, undefined) !== undefined ||
      (this.mem.get(key)?.length ?? 0) > 0 ||
      (this.spilled.get(key) ?? 0) > 0
    );
  }

  private del(key: string): boolean {
    const existed = this.exists(key);
    if (this.loadMeta(key) !== null) this.w("DELETE FROM meta WHERE key = ?", key);
    this.meta.set(key, null);
    this.beatMem.delete(key);
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.att(ws);
      if (key in att.beats) {
        delete att.beats[key];
        ws.serializeAttachment(att);
      }
    }
    this.mem.delete(key);
    this.acked.delete(key);
    if ((this.spilled.get(key) ?? 0) > 0) this.w("DELETE FROM spill WHERE stream = ?", key);
    this.spilled.delete(key);
    return existed;
  }

  private att(ws: WebSocket): Attachment {
    const a = (ws.deserializeAttachment() ?? {}) as Partial<Attachment>;
    return { sid: a.sid ?? "", waits: a.waits ?? {}, beats: a.beats ?? {}, userId: a.userId ?? "", bytes: a.bytes ?? 0, msgs: a.msgs ?? 0 };
  }
}

// ---- ids --------------------------------------------------------------------------------------

function parseId(s: unknown): Id {
  const m = String(s ?? "").match(/^(\d+)(?:-(\d+))?$/);
  if (!m) throw new Error(`bad stream id: ${s}`);
  return { ms: Number(m[1]), seq: Number(m[2] ?? 0) };
}

const fmt = (id: Id): string => `${id.ms}-${id.seq}`;
const after = (a: Id, b: Id): boolean => a.ms > b.ms || (a.ms === b.ms && a.seq > b.seq);

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || v.length === 0) throw new Error(`${name} must be a non-empty string`);
  return v;
}

