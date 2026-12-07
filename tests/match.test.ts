import { describe, expect, it } from "vitest";
import { checkSlot, evaluate, rank, type MatchPatient, type MatchProvider } from "../server/match.ts";

const now = new Date("2026-03-02T00:00:00Z");
const win = { from: now, days: 14, now };

function provider(over: Partial<MatchProvider> = {}): MatchProvider {
  return {
    id: "p1",
    name: "Dr. A",
    timezone: "America/Los_Angeles",
    active: true,
    treatsChildren: false,
    acceptsSelfPay: true,
    licenses: new Map([["CA", "2030-01-01"]]),
    networks: new Set(["harbor"]),
    windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 9 * 60, endMinute: 12 * 60 })),
    busy: [],
    ...over,
  };
}

const adult: MatchPatient = {
  id: "pt",
  state: "CA",
  timezone: "America/Los_Angeles",
  dateOfBirth: "1990-01-01",
  payerId: "harbor",
};

const reasons = (o: ReturnType<typeof evaluate>) => (o.ok ? [] : o.reasons);

describe("evaluate", () => {
  it("matches a licensed, in-network, active provider", () => {
    const o = evaluate(adult, provider(), win);
    expect(o.ok).toBe(true);
    if (o.ok) expect(o.payment).toBe("INSURANCE");
  });

  it("lists every provider-level reason at once", () => {
    const o = evaluate(adult, provider({ active: false, licenses: new Map([["NV", "2030-01-01"]]), networks: new Set() }), win);
    expect(reasons(o)).toEqual(["INACTIVE", "NOT_LICENSED_IN_STATE", "OUT_OF_NETWORK"]);
  });

  it("uses self-pay for a patient without insurance and respects providers that do not take it", () => {
    const uninsured = { ...adult, payerId: null };
    const ok = evaluate(uninsured, provider({ networks: new Set() }), win);
    expect(ok.ok && ok.payment).toBe("SELF_PAY");
    expect(reasons(evaluate(uninsured, provider({ acceptsSelfPay: false }), win))).toEqual(["SELF_PAY_NOT_ACCEPTED"]);
  });

  it("lets an insured patient choose self-pay with an out-of-network provider", () => {
    const o = evaluate(adult, provider({ networks: new Set(["other"]) }), win, "SELF_PAY");
    expect(o.ok).toBe(true);
  });

  it("drops slots after the licence expires, counting the date in the patient's zone", () => {
    const o = evaluate(adult, provider({ licenses: new Map([["CA", "2026-03-04"]]) }), win);
    expect(o.ok).toBe(true);
    if (!o.ok) return;
    const last = o.slots[o.slots.length - 1].start;
    expect(last.toISOString()).toBe("2026-03-04T19:00:00.000Z"); // 11:00 PST on the last valid day
  });

  it("reports LICENSE_EXPIRED when every slot is past the licence", () => {
    expect(reasons(evaluate(adult, provider({ licenses: new Map([["CA", "2026-03-01"]]) }), win))).toEqual(["LICENSE_EXPIRED"]);
  });

  it("uses the patient's calendar date: 21:00 Pacific on the 3rd is already the 4th in New York", () => {
    const eastern = { ...adult, state: "NY", timezone: "America/New_York" };
    const evening = provider({
      licenses: new Map([["NY", "2026-03-03"]]),
      windows: [{ weekday: 2, startMinute: 21 * 60, endMinute: 22 * 60 }], // Tuesday 3 March, 21:00 PST
    });
    expect(reasons(evaluate(eastern, evening, win))).toEqual(["LICENSE_EXPIRED"]);
    expect(reasons(evaluate({ ...eastern, timezone: "America/Los_Angeles" }, evening, win))).toEqual([]);
  });

  it("offers an adult-only provider from the patient's 18th birthday on", () => {
    const teen = { ...adult, dateOfBirth: "2008-03-05" };
    const o = evaluate(teen, provider(), win);
    expect(o.ok).toBe(true);
    if (o.ok) expect(o.slots[0].start.toISOString()).toBe("2026-03-05T17:00:00.000Z");
    expect(evaluate(teen, provider({ treatsChildren: true }), win).ok && true).toBe(true);
  });

  it("reports MINOR_NOT_TREATED when the patient stays under 18 for the whole window", () => {
    expect(reasons(evaluate({ ...adult, dateOfBirth: "2012-01-01" }, provider(), win))).toEqual(["MINOR_NOT_TREATED"]);
  });

  it("reports NO_OPEN_SLOTS when the calendar is full", () => {
    const full = provider({ busy: [{ start: new Date("2026-01-01T00:00:00Z"), end: new Date("2027-01-01T00:00:00Z") }] });
    expect(reasons(evaluate(adult, full, win))).toEqual(["NO_OPEN_SLOTS"]);
  });
});

describe("rank", () => {
  it("orders matches by soonest slot, then name; exclusions by name", () => {
    const late = provider({ id: "late", name: "Dr. Early-name", windows: [{ weekday: 5, startMinute: 600, endMinute: 660 }] });
    const soonB = provider({ id: "b", name: "Dr. B" });
    const soonA = provider({ id: "a", name: "Dr. A" });
    const outZ = provider({ id: "z", name: "Dr. Z", active: false });
    const outC = provider({ id: "c", name: "Dr. C", active: false });
    const r = rank([late, soonB, outZ, soonA, outC].map((p) => evaluate(adult, p, win)));
    expect(r.matches.map((m) => m.provider.id)).toEqual(["a", "b", "late"]);
    expect(r.excluded.map((m) => m.provider.id)).toEqual(["c", "z"]);
  });
});

describe("checkSlot", () => {
  const p = provider();
  it("accepts an offered slot", () => {
    expect(checkSlot(adult, p, new Date("2026-03-03T17:00:00Z"), now)).toEqual({ ok: true, payment: "INSURANCE" });
  });
  it("rejects a time outside the provider's hours or off the slot grid", () => {
    expect(checkSlot(adult, p, new Date("2026-03-03T03:00:00Z"), now)).toMatchObject({ code: "SLOT_NOT_OFFERED" });
    expect(checkSlot(adult, p, new Date("2026-03-03T17:30:00Z"), now)).toMatchObject({ code: "SLOT_NOT_OFFERED" });
  });
  it("names the date rule when the slot exists but this patient cannot take it", () => {
    const teen = { ...adult, dateOfBirth: "2008-03-05" };
    expect(checkSlot(teen, p, new Date("2026-03-04T17:00:00Z"), now)).toEqual({
      ok: false,
      code: "NOT_ELIGIBLE",
      reasons: ["MINOR_NOT_TREATED"],
    });
  });
});
