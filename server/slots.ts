import { DateTime, Interval } from "luxon";

/** A weekly window in the provider's own time zone. weekday: 1 = Monday … 7 = Sunday (ISO). */
export interface WeeklyWindow {
  weekday: number;
  startMinute: number;
  endMinute: number;
}

export interface Busy {
  start: Date;
  end: Date;
}

export interface Slot {
  start: Date;
  end: Date;
  /** The provider-local calendar date of the slot (yyyy-MM-dd). */
  providerDate: string;
}

export interface SlotQuery {
  timezone: string;
  windows: WeeklyWindow[];
  busy: Busy[];
  from: Date;
  days: number;
  now: Date;
  minutes?: number;
  leadHours?: number;
}

export const SLOT_MINUTES = 60;
export const LEAD_HOURS = 24;

/**
 * Expands weekly availability into concrete, absolute (UTC) slots.
 *
 * Wall-clock rules:
 * - A start time that does not exist (spring-forward gap) is skipped, not shifted.
 * - A start time that exists twice (fall-back) is offered once, at the first occurrence.
 * - Slot length is absolute time, so a slot that crosses a DST change is still 60 real minutes.
 */
export function expandSlots(q: SlotQuery): Slot[] {
  const minutes = q.minutes ?? SLOT_MINUTES;
  const earliest = q.now.getTime() + (q.leadHours ?? LEAD_HOURS) * 3_600_000;
  const rangeEnd = DateTime.fromJSDate(q.from, { zone: q.timezone }).startOf("day").plus({ days: q.days });
  const busy = q.busy.map((b) => Interval.fromDateTimes(DateTime.fromJSDate(b.start), DateTime.fromJSDate(b.end)));
  const out: Slot[] = [];

  let day = DateTime.fromJSDate(q.from, { zone: q.timezone }).startOf("day");
  while (day < rangeEnd) {
    for (const w of q.windows) {
      if (w.weekday !== day.weekday) continue;
      for (let m = w.startMinute; m + minutes <= w.endMinute; m += minutes) {
        const hour = Math.floor(m / 60);
        const minute = m % 60;
        const local = DateTime.fromObject(
          { year: day.year, month: day.month, day: day.day, hour, minute },
          { zone: q.timezone },
        );
        // An ambiguous local time (fall-back) has two instants; take the first.
        const start = local.getPossibleOffsets().reduce((a, b) => (b < a ? b : a), local);
        // Luxon moves a non-existent local time forward; such a slot was never on the provider's calendar.
        if (local.hour !== hour || local.minute !== minute) continue;
        const end = start.plus({ minutes });
        if (start.toMillis() < earliest) continue;
        if (start.toMillis() < q.from.getTime()) continue;
        const slot = Interval.fromDateTimes(start, end);
        if (busy.some((b) => b.overlaps(slot))) continue;
        out.push({ start: start.toUTC().toJSDate(), end: end.toUTC().toJSDate(), providerDate: day.toISODate()! });
      }
    }
    day = day.plus({ days: 1 });
  }
  out.sort((a, b) => a.start.getTime() - b.start.getTime());
  return dedupe(out);
}

function dedupe(slots: Slot[]): Slot[] {
  const seen = new Set<number>();
  return slots.filter((s) => {
    const t = s.start.getTime();
    if (seen.has(t)) return false;
    seen.add(t);
    return true;
  });
}

/** Whole years between a birth date and a calendar date, both yyyy-MM-dd. */
export function ageOn(dateOfBirth: string, onDate: string): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number);
  const [y, m, d] = onDate.split("-").map(Number);
  let age = y - by;
  if (m < bm || (m === bm && d < bd)) age -= 1;
  return age;
}
