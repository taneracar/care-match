import { describe, expect, it } from "vitest";
import { ageOn, expandSlots, type WeeklyWindow } from "../server/slots.ts";

const iso = (d: Date) => d.toISOString();
const sunday: WeeklyWindow[] = [{ weekday: 7, startMinute: 0, endMinute: 4 * 60 }];
const longAgo = new Date("2000-01-01T00:00:00Z");

describe("expandSlots", () => {
  it("skips start times that do not exist on the spring-forward day (Los Angeles, 2026-03-08)", () => {
    const slots = expandSlots({
      timezone: "America/Los_Angeles",
      windows: sunday,
      busy: [],
      from: new Date("2026-03-08T08:00:00Z"),
      days: 1,
      now: longAgo,
    });
    // 00:00 PST, 01:00 PST, (02:00 does not exist), 03:00 PDT
    expect(slots.map((s) => iso(s.start))).toEqual([
      "2026-03-08T08:00:00.000Z",
      "2026-03-08T09:00:00.000Z",
      "2026-03-08T10:00:00.000Z",
    ]);
  });

  it("offers a repeated fall-back hour once and keeps every slot 60 real minutes (2026-11-01)", () => {
    const slots = expandSlots({
      timezone: "America/Los_Angeles",
      windows: sunday,
      busy: [],
      from: new Date("2026-11-01T07:00:00Z"),
      days: 1,
      now: longAgo,
    });
    expect(slots.map((s) => iso(s.start))).toEqual([
      "2026-11-01T07:00:00.000Z", // 00:00 PDT
      "2026-11-01T08:00:00.000Z", // 01:00 PDT (first occurrence)
      "2026-11-01T10:00:00.000Z", // 02:00 PST
      "2026-11-01T11:00:00.000Z", // 03:00 PST
    ]);
    for (const s of slots) expect(s.end.getTime() - s.start.getTime()).toBe(3_600_000);
  });

  it("keeps Phoenix on the same UTC hour across the US DST change (no DST in Arizona)", () => {
    const monday: WeeklyWindow[] = [{ weekday: 1, startMinute: 9 * 60, endMinute: 10 * 60 }];
    const slots = expandSlots({
      timezone: "America/Phoenix",
      windows: monday,
      busy: [],
      from: new Date("2026-03-02T00:00:00Z"),
      days: 14,
      now: longAgo,
    });
    expect(slots.map((s) => iso(s.start))).toEqual(["2026-03-02T16:00:00.000Z", "2026-03-09T16:00:00.000Z"]);
  });

  it("enforces the 24-hour lead time", () => {
    const daily: WeeklyWindow[] = [1, 2, 3].map((weekday) => ({ weekday, startMinute: 9 * 60, endMinute: 11 * 60 }));
    const slots = expandSlots({
      timezone: "UTC",
      windows: daily,
      busy: [],
      from: new Date("2026-03-02T00:00:00Z"),
      days: 3,
      now: new Date("2026-03-02T09:30:00Z"),
    });
    expect(iso(slots[0].start)).toBe("2026-03-03T10:00:00.000Z");
  });

  it("removes slots that overlap busy time but keeps back-to-back ones", () => {
    const slots = expandSlots({
      timezone: "UTC",
      windows: [{ weekday: 1, startMinute: 9 * 60, endMinute: 13 * 60 }],
      busy: [
        { start: new Date("2026-03-02T09:30:00Z"), end: new Date("2026-03-02T10:00:00Z") }, // partial overlap with 09:00
        { start: new Date("2026-03-02T11:00:00Z"), end: new Date("2026-03-02T12:00:00Z") }, // exact 11:00
      ],
      from: new Date("2026-03-02T00:00:00Z"),
      days: 1,
      now: longAgo,
    });
    expect(slots.map((s) => iso(s.start))).toEqual(["2026-03-02T10:00:00.000Z", "2026-03-02T12:00:00.000Z"]);
  });

  it("walks days in the provider's zone, not UTC", () => {
    // Monday 17:00-18:00 in Tokyo is Monday 08:00Z; from Sunday 20:00Z (Monday 05:00 Tokyo).
    const slots = expandSlots({
      timezone: "Asia/Tokyo",
      windows: [{ weekday: 1, startMinute: 17 * 60, endMinute: 18 * 60 }],
      busy: [],
      from: new Date("2026-03-01T20:00:00Z"),
      days: 1,
      now: longAgo,
    });
    expect(slots.map((s) => iso(s.start))).toEqual(["2026-03-02T08:00:00.000Z"]);
  });
});

describe("ageOn", () => {
  it("counts birthdays by calendar date", () => {
    expect(ageOn("2008-12-20", "2026-12-19")).toBe(17);
    expect(ageOn("2008-12-20", "2026-12-20")).toBe(18);
  });

  it("treats a 29 February birthday as reached on 1 March in common years", () => {
    expect(ageOn("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageOn("2008-02-29", "2026-03-01")).toBe(18);
  });
});
