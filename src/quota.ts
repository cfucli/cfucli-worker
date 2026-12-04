import { json, type Env } from "./util";
import type { DirectoryDO } from "./directory";

/**
 * Relay quotas, kept by the directory (prp/000M02-relay-quota-design.md in the cfucli workspace).
 *
 * Cloudflare bills a Durable Object per request: a WebSocket connect is one, and every twenty
 * INCOMING messages are one more; what goes out is free. On the free plan the limit is per UTC day
 * and, once crossed, fails for everyone. So the relay is budgeted in those request units, and the
 * person sees bytes.
 *
 * Fairness, in the user's words: people who did not cross their limit should not suffer. A month
 * quota is the month budget shared among the people active this month; and when a day runs short,
 * only those above their fair share of that day are turned away, never everyone.
 *
 * Signaling (sessions, the directory, sign-in) is never counted or refused here.
 */

const GiB = 1024 ** 3;
const DAY_MS = 86_400_000;
const BUSY_AT = 0.8; // share of the day's units after which only the light users may relay

export type Usage = {
  month: string; usedBytes: number; quotaBytes: number; leftBytes: number; resetAt: string;
  todayUnits: number; dailyUnits: number; dayUsedUnits: number; busy: boolean; refused: string | null;
};

export function settings(env: Env) {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  const dailyUnits = n(env.RELAY_DAILY_UNITS, 60_000);
  return {
    enabled: (env.RELAY_ENABLED ?? "1") !== "0",
    dailyUnits,
    // Half of what the daily units could carry at 1 MiB messages, over thirty days.
    monthlyBytes: n(env.RELAY_MONTHLY_BYTES, Math.floor(30 * dailyUnits * 20 * 1024 * 1024 * 0.5)),
    floorBytes: n(env.RELAY_FLOOR_BYTES, 2 * GiB),
    ceilingBytes: n(env.RELAY_CEILING_BYTES, 200 * GiB),
  };
}

export const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);
export const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

export function nextMonthStart(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

export function initQuotaTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS relay_month (user_id TEXT NOT NULL, month TEXT NOT NULL, bytes INTEGER NOT NULL,
      units REAL NOT NULL, PRIMARY KEY (user_id, month));
    CREATE TABLE IF NOT EXISTS relay_day (user_id TEXT NOT NULL, day TEXT NOT NULL, units REAL NOT NULL,
      PRIMARY KEY (user_id, day));
    CREATE TABLE IF NOT EXISTS relay_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relay_override (user_id TEXT PRIMARY KEY, quota_bytes INTEGER NOT NULL, note TEXT);
  `);
}

/** The month quota for everyone: budget / active people, within floor and ceiling. Run daily by the cron. */
export function recompute(d: DirectoryDO, now = Date.now()): { mau: number; quotaBytes: number } {
  const s = settings(d.vars);
  const d0 = new Date(now);
  const monthStart = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), 1);
  const lastMonthStart = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() - 1, 1);
  const seen = Number(d.one("SELECT COUNT(DISTINCT user_id) AS n FROM machines WHERE last_seen >= ?", monthStart)?.n ?? 0);
  // Early in a month few have come back yet; last month's count is the better projection until passed.
  const lastMau = Number(state(d, `mau:${monthOf(lastMonthStart)}`) ?? 0);
  const mau = Math.max(1, seen, lastMau);
  const quotaBytes = Math.round(Math.min(s.ceilingBytes, Math.max(s.floorBytes, s.monthlyBytes / mau)));
  setState(d, `mau:${monthOf(now)}`, String(Math.max(seen, Number(state(d, `mau:${monthOf(now)}`) ?? 0))));
  setState(d, "quota", JSON.stringify({ month: monthOf(now), mau, quotaBytes, at: now }));
  d.sql.exec("DELETE FROM relay_day WHERE day < ?", dayOf(now - 2 * DAY_MS));
  return { mau, quotaBytes };
}

function quotaFor(d: DirectoryDO, userId: string, now: number): number {
  const o = d.one("SELECT quota_bytes FROM relay_override WHERE user_id = ?", userId);
  if (o) return Number(o.quota_bytes);
  const q = JSON.parse(state(d, "quota") ?? "null") as { month: string; quotaBytes: number; at: number } | null;
  if (!q || q.month !== monthOf(now) || now - q.at > DAY_MS + 3_600_000) return recompute(d, now).quotaBytes;
  return q.quotaBytes;
}

/** Where this person stands, and the reason they would be refused now (null when they may relay). */
export function usage(d: DirectoryDO, userId: string, now = Date.now()): Usage {
  const s = settings(d.vars);
  const month = monthOf(now), day = dayOf(now);
  const usedBytes = Number(d.one("SELECT bytes FROM relay_month WHERE user_id = ? AND month = ?", userId, month)?.bytes ?? 0);
  const todayUnits = Number(d.one("SELECT units FROM relay_day WHERE user_id = ? AND day = ?", userId, day)?.units ?? 0);
  const dayRow = d.one("SELECT COALESCE(SUM(units), 0) AS u, COUNT(*) AS n FROM relay_day WHERE day = ?", day);
  const dayUsedUnits = Number(dayRow?.u ?? 0);
  // One seat is always kept for someone who has not relayed today yet (the asker, or the next person),
  // so a lone heavy user cannot take the last fifth of a busy day from everyone who comes later.
  const relayersToday = Number(dayRow?.n ?? 0) + 1;
  const quotaBytes = quotaFor(d, userId, now);
  const resetAt = new Date(nextMonthStart(now)).toISOString();
  const resetDay = resetAt.slice(0, 10);
  const busy = dayUsedUnits >= BUSY_AT * s.dailyUnits;
  let refused: string | null = null;
  if (!s.enabled) refused = "the cfucli relay is switched off for now; direct and hole-punched connections still work";
  else if (usedBytes >= quotaBytes) refused = `your relay quota for ${month} is used up (${fmt(usedBytes)} of ${fmt(quotaBytes)}); it resets on ${resetDay}. Direct and hole-punched connections still work, and you can run your own relay: cfucli relay own --help`;
  else if (dayUsedUnits >= s.dailyUnits) refused = "the cfucli relay has used all of today's capacity; it frees at 00:00 UTC. Direct and hole-punched connections still work";
  else if (busy && todayUnits >= s.dailyUnits / relayersToday) refused = "the cfucli relay is busy today and you have used more than your share of it today; it frees at 00:00 UTC. Direct and hole-punched connections still work";
  return { month, usedBytes, quotaBytes, leftBytes: Math.max(0, quotaBytes - usedBytes), resetAt, todayUnits, dailyUnits: s.dailyUnits, dayUsedUnits, busy, refused };
}

/** Adds what a relay socket carried for one person; answers whether it must stop. */
export function account(d: DirectoryDO, userId: string, bytes: number, units: number, now = Date.now()): { stop: string | null } {
  d.sql.exec(`INSERT INTO relay_month (user_id, month, bytes, units) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, month) DO UPDATE SET bytes = bytes + excluded.bytes, units = units + excluded.units`, userId, monthOf(now), bytes, units);
  d.sql.exec(`INSERT INTO relay_day (user_id, day, units) VALUES (?, ?, ?)
    ON CONFLICT (user_id, day) DO UPDATE SET units = units + excluded.units`, userId, dayOf(now), units);
  return { stop: usage(d, userId, now).refused };
}

/** The directory's relay routes: public usage (Bearer), and the internal ones the Worker and RelayDO call. */
export async function quotaRoute(d: DirectoryDO, request: Request, path: string): Promise<Response> {
  if (path === "/v1/relay/usage" || path === "/internal/relay/admit") {
    const m = await d.machineFor(request);
    if (!m) return json({ error: "sign in to use the cfucli relay (cfucli login); direct and hole-punched connections work without it" }, 401);
    const u = usage(d, m.user_id as string);
    if (path === "/v1/relay/usage") return json(u);
    if (u.refused) return json({ error: u.refused, ...u }, 429);
    return json({ userId: m.user_id, ...u });
  }
  if (path === "/internal/relay/account") {
    const a = (await request.json()) as { userId: string; bytes: number; units: number };
    return json(account(d, String(a.userId), Number(a.bytes) || 0, Number(a.units) || 0));
  }
  if (path === "/internal/relay/recompute") return json(recompute(d));
  return json({ error: "not found" }, 404);
}

function state(d: DirectoryDO, key: string): string | undefined {
  return d.one("SELECT value FROM relay_state WHERE key = ?", key)?.value as string | undefined;
}

function setState(d: DirectoryDO, key: string, value: string): void {
  d.sql.exec("INSERT INTO relay_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
}

export function fmt(b: number): string {
  if (b >= GiB) return `${(b / GiB).toFixed(1)} GiB`;
  return `${Math.round(b / 1024 / 1024)} MiB`;
}
