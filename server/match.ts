import { DateTime } from "luxon";
import { ageOn, expandSlots, type Busy, type Slot, type WeeklyWindow } from "./slots.ts";

export type Payment = "INSURANCE" | "SELF_PAY";

export type ExclusionReason =
  | "INACTIVE"
  | "NOT_LICENSED_IN_STATE"
  | "LICENSE_EXPIRED"
  | "MINOR_NOT_TREATED"
  | "OUT_OF_NETWORK"
  | "SELF_PAY_NOT_ACCEPTED"
  | "NO_OPEN_SLOTS";

export interface MatchPatient {
  id: string;
  state: string;
  timezone: string;
  dateOfBirth: string;
  payerId: string | null;
}

export interface MatchProvider {
  id: string;
  name: string;
  timezone: string;
  active: boolean;
  treatsChildren: boolean;
  acceptsSelfPay: boolean;
  /** state → last valid day (yyyy-MM-dd, inclusive). */
  licenses: Map<string, string>;
  networks: Set<string>;
  windows: WeeklyWindow[];
  busy: Busy[];
}

export interface Window {
  from: Date;
  days: number;
  now: Date;
}

export type MatchOutcome =
  | { ok: true; provider: MatchProvider; payment: Payment; slots: Slot[] }
  | { ok: false; provider: MatchProvider; reasons: ExclusionReason[] };

export const ADULT_AGE = 18;

export function defaultPayment(patient: MatchPatient): Payment {
  return patient.payerId ? "INSURANCE" : "SELF_PAY";
}

/**
 * Decides whether one provider can see one patient, and on which slots.
 *
 * Provider-level rules (licence held at all, network, self-pay, active) give reasons up front.
 * Date-dependent rules (licence expiry, the patient's 18th birthday) are applied per slot, on the
 * visit's calendar date in the patient's own time zone, because that is where care is delivered.
 */
export function evaluate(patient: MatchPatient, provider: MatchProvider, w: Window, payment = defaultPayment(patient)): MatchOutcome {
  const reasons = providerReasons(patient, provider, payment);
  if (reasons.length) return { ok: false, provider, reasons };

  const all = expandSlots({ timezone: provider.timezone, windows: provider.windows, busy: provider.busy, ...w });
  const dateReasons = new Set<ExclusionReason>();
  const slots = all.filter((s) => {
    const r = slotReason(patient, provider, s.start);
    if (r) dateReasons.add(r);
    return !r;
  });
  if (slots.length) return { ok: true, provider, payment, slots };
  return { ok: false, provider, reasons: dateReasons.size ? [...dateReasons].sort() : ["NO_OPEN_SLOTS"] };
}

/** Rules that do not depend on the date. */
export function providerReasons(patient: MatchPatient, provider: MatchProvider, payment: Payment): ExclusionReason[] {
  const reasons: ExclusionReason[] = [];
  if (!provider.active) reasons.push("INACTIVE");
  if (!provider.licenses.has(patient.state)) reasons.push("NOT_LICENSED_IN_STATE");
  if (payment === "INSURANCE") {
    if (!patient.payerId || !provider.networks.has(patient.payerId)) reasons.push("OUT_OF_NETWORK");
  } else if (!provider.acceptsSelfPay) {
    reasons.push("SELF_PAY_NOT_ACCEPTED");
  }
  return reasons;
}

/** Rules that depend on the visit's calendar date in the patient's time zone. Null when the slot is fine. */
export function slotReason(patient: MatchPatient, provider: MatchProvider, start: Date): ExclusionReason | null {
  const visitDate = DateTime.fromJSDate(start, { zone: patient.timezone }).toISODate()!;
  const licenseEnd = provider.licenses.get(patient.state);
  if (!licenseEnd || visitDate > licenseEnd) return "LICENSE_EXPIRED";
  if (!provider.treatsChildren && ageOn(patient.dateOfBirth, visitDate) < ADULT_AGE) return "MINOR_NOT_TREATED";
  return null;
}

export type SlotCheck =
  | { ok: true; payment: Payment }
  | { ok: false; code: "NOT_ELIGIBLE" | "SLOT_NOT_OFFERED"; reasons: ExclusionReason[] };

/**
 * Server-side re-check of one requested start time. Bookings are NOT counted as busy here:
 * the database exclusion constraint is the single judge of races.
 */
export function checkSlot(
  patient: MatchPatient,
  provider: MatchProvider,
  start: Date,
  now: Date,
  payment = defaultPayment(patient),
): SlotCheck {
  const reasons = providerReasons(patient, provider, payment);
  if (reasons.length) return { ok: false, code: "NOT_ELIGIBLE", reasons };
  const offered = expandSlots({
    timezone: provider.timezone,
    windows: provider.windows,
    busy: provider.busy,
    from: new Date(start.getTime() - 86_400_000),
    days: 3,
    now,
  }).some((s) => s.start.getTime() === start.getTime());
  if (!offered) return { ok: false, code: "SLOT_NOT_OFFERED", reasons: [] };
  const r = slotReason(patient, provider, start);
  return r ? { ok: false, code: "NOT_ELIGIBLE", reasons: [r] } : { ok: true, payment };
}

/** Matches sorted by soonest open slot, then name, so the list is stable between requests. */
export function rank(outcomes: MatchOutcome[]) {
  const matches = outcomes.filter((o): o is Extract<MatchOutcome, { ok: true }> => o.ok);
  const excluded = outcomes.filter((o): o is Extract<MatchOutcome, { ok: false }> => !o.ok);
  matches.sort(
    (a, b) => a.slots[0].start.getTime() - b.slots[0].start.getTime() || a.provider.name.localeCompare(b.provider.name),
  );
  excluded.sort((a, b) => a.provider.name.localeCompare(b.provider.name));
  return { matches, excluded };
}
