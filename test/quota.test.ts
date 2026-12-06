// The arithmetic and the rule of the daily relay budget (prp 000Y); pure, no server needed:  bun test test/quota.test.ts
import { expect, test } from "bun:test";
import { dailyPool, dailyShare, refusal, sharingUsers, type Day } from "../src/share";

const GiB = 1024 ** 3;

test("users are rounded up to the next hundred, never below 200", () => {
  expect(sharingUsers(0)).toBe(200);
  expect(sharingUsers(199)).toBe(200);
  expect(sharingUsers(200)).toBe(200);
  expect(sharingUsers(201)).toBe(300);
  expect(sharingUsers(250)).toBe(300);
  expect(sharingUsers(300.4)).toBe(400);
});

test("the share for 200 and for 300 people out of 200 GiB a month", () => {
  expect(dailyPool(200 * GiB)).toBe(Math.floor(200 * GiB / 30)); // about 6.7 GiB
  expect(dailyShare(200 * GiB, 200) / 1024 ** 2).toBeCloseTo(34.1, 1); // about 34 MB
  expect(dailyShare(200 * GiB, 300) / 1024 ** 2).toBeCloseTo(22.8, 1);
});

const day = (o: Partial<Day>): Day => ({
  enabled: true, poolBytes: 1000, poolUsedBytes: 0, shareBytes: 10, usedBytes: 0, dailyUnits: 100, dayUsedUnits: 0, ...o,
});

test("overuse is allowed while the day has room", () => {
  expect(refusal(day({ usedBytes: 500, poolUsedBytes: 500 }))).toBeNull();
});

test("past the share is refused once the day is busy (80 percent), a light user is still served", () => {
  expect(refusal(day({ usedBytes: 500, poolUsedBytes: 800 }))).toBe("busy-over-share");
  expect(refusal(day({ usedBytes: 5, poolUsedBytes: 900 }))).toBeNull();
  expect(refusal(day({ usedBytes: 500, dayUsedUnits: 80 }))).toBe("busy-over-share"); // the units guard counts the same way
});

test("nobody is served once the pool or the day's units are used up", () => {
  expect(refusal(day({ poolUsedBytes: 1000 }))).toBe("used-up");
  expect(refusal(day({ dayUsedUnits: 100 }))).toBe("used-up");
});

test("switched off refuses everyone", () => {
  expect(refusal(day({ enabled: false }))).toBe("off");
});
