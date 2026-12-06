import { json, type Env } from "./util";
import type { DirectoryDO } from "./directory";
import { BUSY_AT, dailyPool, dailyShare, refusal, sharingUsers } from "./share";

/**
 * Relay quota as a daily budget (prp 000Y in the cfucli workspace; it replaces the month quota of 000M02).
 *
 * Nobody has a monthly quota. The monthly budget over thirty days is the day's pool; the pool is split into one
 * share per registered person (the 30-day average of registered users, rounded up to the next hundred, at least
 * 200), whether they use the relay or not. A person within their share always relays. Past it they may still
 * relay (a permitted overuse) while the day's pool has room: refused once the pool is 80 percent used (then only
 * people within their share go on) and for everyone once it is used up. Everything resets at 00:00 UTC, the
 * moment the Cloudflare free plan's own daily limits reset.
 *
 * Cloudflare bills a Durable Object per request (a connect, and every twenty incoming messages); the day's
 * capacity in those units stays as the second guard beside the bytes budget.
 *
 * Session traffic counts too. The directory and sign-in are never counted or refused. An own relay's key is
 * not metered at all (the Worker never names a user for it).
 */

const DAY_MS = 86_400_000;
const GiB = 1024 ** 3;

export type Usage = {
  period: "day"; day: string;
  /** Bytes this person relayed today; their share of today; what is left of the share; the next reset. */
  usedBytes: number; quotaBytes: number; leftBytes: number; resetAt: string;
  poolBytes: number; poolUsedBytes: number; users: number; over: boolean;
  todayUnits: number; dailyUnits: number; dayUsedUnits: number; busy: boolean; refused: string | null;
  /** For clients up to 0.6.0, which read "month" as text. */
  month: string;
};

export function settings(env: Env) {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: (env.RELAY_ENABLED ?? "1") !== "0",
    dailyUnits: n(env.RELAY_DAILY_UNITS, 60_000),
    monthlyBytes: n(env.RELAY_MONTHLY_BYTES, 200 * GiB),
    minUsers: n(env.RELAY_MIN_USERS, 200),
    userStep: n(env.RELAY_USER_STEP, 100),
  };
}

export const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
export const nextDayStart = (t: number) => Math.floor(t / DAY_MS) * DAY_MS + DAY_MS;

export function initQuotaTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS relay_day (user_id TEXT NOT NULL, day TEXT NOT NULL, units REAL NOT NULL,
      PRIMARY KEY (user_id, day));
    CREATE TABLE IF NOT EXISTS relay_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  try {
    sql.exec("ALTER TABLE relay_day ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0");
  } catch {
    // already there
  }
}

/** Daily housekeeping (cron): today's registered count into the snapshots, old days dropped. */
export function recompute(d: DirectoryDO, now = Date.now()): { users: number } {
  const users = sharedBy(d, now);
  d.sql.exec("DELETE FROM relay_day WHERE day < ?", dayOf(now - 2 * DAY_MS));
  d.sql.exec("DELETE FROM relay_state WHERE key LIKE 'users:%' AND key < ?", `users:${dayOf(now - 31 * DAY_MS)}`);
  return { users };
}

/** N: the people the budget is shared among. Today's registered count is kept as a snapshot; the average runs over the last 30 days. */
function sharedBy(d: DirectoryDO, now: number): number {
  const s = settings(d.vars);
  const registered = Number(d.one("SELECT COUNT(*) AS n FROM users")?.n ?? 0);
  setState(d, `users:${dayOf(now)}`, String(registered));
  const from = `users:${dayOf(now - 29 * DAY_MS)}`, to = `users:${dayOf(now)}`;
  const row = d.one("SELECT AVG(CAST(value AS REAL)) AS a FROM relay_state WHERE key >= ? AND key <= ? AND key LIKE 'users:%'", from, to);
  return sharingUsers(Number(row?.a ?? registered), s.minUsers, s.userStep);
}

/** Where this person stands today, and the reason they would be refused now (null when they may relay). */
export function usage(d: DirectoryDO, userId: string, now = Date.now()): Usage {
  const s = settings(d.vars);
  const day = dayOf(now);
  const users = sharedBy(d, now);
  const poolBytes = dailyPool(s.monthlyBytes), shareBytes = dailyShare(s.monthlyBytes, users);
  const mine = d.one("SELECT bytes, units FROM relay_day WHERE user_id = ? AND day = ?", userId, day);
  const usedBytes = Number(mine?.bytes ?? 0), todayUnits = Number(mine?.units ?? 0);
  const all = d.one("SELECT COALESCE(SUM(bytes), 0) AS b, COALESCE(SUM(units), 0) AS u FROM relay_day WHERE day = ?", day);
  const poolUsedBytes = Number(all?.b ?? 0), dayUsedUnits = Number(all?.u ?? 0);
  const over = usedBytes >= shareBytes;
  const why = refusal({ enabled: s.enabled, poolBytes, poolUsedBytes, shareBytes, usedBytes, dailyUnits: s.dailyUnits, dayUsedUnits });
  const busy = poolUsedBytes >= BUSY_AT * poolBytes || dayUsedUnits >= BUSY_AT * s.dailyUnits;
  const resetAt = new Date(nextDayStart(now)).toISOString();
  const refused = why === "off" ? "the cfucli relay is switched off for now"
    : why === "used-up" ? "the cfucli relay has used all of today's capacity (it frees at 00:00 UTC)"
    : why === "busy-over-share" ? `you have used your share of today (${fmt(usedBytes)} of ${fmt(shareBytes)}) and the relay is busy; it frees at 00:00 UTC` : null;
  return {
    period: "day", day, usedBytes, quotaBytes: shareBytes, leftBytes: Math.max(0, shareBytes - usedBytes), resetAt,
    poolBytes, poolUsedBytes, users, over, todayUnits, dailyUnits: s.dailyUnits, dayUsedUnits, busy, refused, month: day,
  };
}

/** Adds what a relay socket carried for one person today; answers whether it must stop. */
export function account(d: DirectoryDO, userId: string, bytes: number, units: number, now = Date.now()): { stop: string | null } {
  d.sql.exec(`INSERT INTO relay_day (user_id, day, units, bytes) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, day) DO UPDATE SET units = units + excluded.units, bytes = bytes + excluded.bytes`, userId, dayOf(now), units, bytes);
  return { stop: usage(d, userId, now).refused };
}

/** The directory's relay routes: public usage (Bearer), and the internal ones the Worker and RelayDO call. */
export async function quotaRoute(d: DirectoryDO, request: Request, path: string): Promise<Response> {
  if (path === "/v1/relay/usage" || path === "/internal/relay/admit") {
    const m = await d.machineFor(request);
    if (!m) return json({ error: "the shared cfucli relay needs you to sign in: cfucli login" }, 401);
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

function setState(d: DirectoryDO, key: string, value: string): void {
  d.sql.exec("INSERT INTO relay_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
}

export function fmt(b: number): string {
  if (b >= GiB) return `${(b / GiB).toFixed(1)} GiB`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KiB`;
  return `${Math.round(b / 1024 / 1024)} MiB`;
}
