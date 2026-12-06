/** Pure budget arithmetic of the daily relay quota (prp 000Y), kept free of imports so tests can run it directly. */

export const DAYS_IN_BUDGET = 30;

/** People the budget is shared among: the 30-day average of registered users, rounded UP to the next step, never below min. */
export function sharingUsers(average: number, min = 200, step = 100): number {
  const up = Math.ceil(Math.max(0, average) / step) * step;
  return Math.max(min, up);
}

/** The day's pool: the monthly budget over thirty days. */
export const dailyPool = (monthlyBytes: number): number => Math.floor(monthlyBytes / DAYS_IN_BUDGET);

/** One person's share of the day's pool. */
export const dailyShare = (monthlyBytes: number, users: number): number => Math.floor(dailyPool(monthlyBytes) / users);

export const BUSY_AT = 0.8; // share of the day's pool (and of its units) after which only people within their share relay

export type Day = {
  enabled: boolean; poolBytes: number; poolUsedBytes: number; shareBytes: number; usedBytes: number;
  dailyUnits: number; dayUsedUnits: number;
};

/** Why this person is refused now, as a code, or null. Within the share: served until the pool or the units are used up. Over it: also stopped once busy. */
export function refusal(x: Day): "off" | "used-up" | "busy-over-share" | null {
  if (!x.enabled) return "off";
  if (x.poolUsedBytes >= x.poolBytes || x.dayUsedUnits >= x.dailyUnits) return "used-up";
  const busy = x.poolUsedBytes >= BUSY_AT * x.poolBytes || x.dayUsedUnits >= BUSY_AT * x.dailyUnits;
  if (busy && x.usedBytes >= x.shareBytes) return "busy-over-share";
  return null;
}
