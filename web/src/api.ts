export interface GqlError {
  message: string;
  path?: (string | number)[];
  extensions?: { code?: string };
}

export class ApiError extends Error {
  errors: GqlError[];
  constructor(errors: GqlError[]) {
    super(errors.map((e) => e.message).join("; "));
    this.errors = errors;
  }
  get code() {
    return this.errors[0]?.extensions?.code;
  }
}

/** Tiny GraphQL client. The x-demo-user header is the demo's stand-in for real authentication. */
export async function gql<T>(user: string, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await fetch("/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", "x-demo-user": user },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as { data?: T; errors?: GqlError[] };
  // Partial data is fine for protected fields that come back null; anything else is an error.
  const blocking = (body.errors ?? []).filter((e) => e.extensions?.code !== "FORBIDDEN" || !e.path || e.path.length < 2);
  if (blocking.length || !body.data) throw new ApiError(blocking.length ? blocking : [{ message: `HTTP ${res.status}` }]);
  return body.data;
}

export type Payment = "INSURANCE" | "SELF_PAY";

export interface Slot {
  startsAt: string;
  endsAt: string;
}

export interface Provider {
  id: string;
  name: string;
  credential: string;
  timezone: string;
  licenses: { state: string; expiresOn: string }[];
  payers: { name: string }[];
}

export interface MatchResult {
  payment: Payment;
  matches: { provider: Provider; slotCount: number; slots: Slot[] }[];
  excluded: { provider: Provider; reasons: string[] }[] | null;
}

export interface Appointment {
  id: string;
  startsAt: string;
  status: "BOOKED" | "CANCELLED";
  payment: Payment;
  provider: { id: string; name: string; credential: string };
  patient: { id: string; name: string; timezone: string; dateOfBirth: string | null } | null;
}

export interface PatientSummary {
  id: string;
  name: string;
  state: string;
  timezone: string;
  payer: { name: string } | null;
}

export interface Viewer {
  id: string;
  displayName: string;
  role: "PATIENT" | "PROVIDER" | "COORDINATOR";
  patient: PatientSummary | null;
  provider: { id: string; name: string; timezone: string } | null;
}

const PROVIDER_FIELDS = `id name credential timezone licenses { state expiresOn } payers { name }`;

export const VIEWER = `{ viewer { id displayName role
  patient { id name state timezone payer { name } }
  provider { id name timezone } } }`;

export const PATIENTS = `{ patients { id name state timezone payer { name } } }`;

export const MATCHES = `query($patientId: ID!, $payment: Payment, $days: Int) {
  providerMatches(patientId: $patientId, payment: $payment, days: $days) {
    payment
    matches { provider { ${PROVIDER_FIELDS} } slotCount slots(first: 50) { startsAt endsAt } }
    excluded { provider { ${PROVIDER_FIELDS} } reasons }
  } }`;

export const APPOINTMENTS = `{ appointments(first: 50) { edges { node {
  id startsAt status payment
  provider { id name credential }
  patient { id name timezone dateOfBirth } } } } }`;

export const BOOK = `mutation($input: BookAppointmentInput!) { bookAppointment(input: $input) {
  appointment { id startsAt } error { code message reasons } } }`;

export const CANCEL = `mutation($id: ID!) { cancelAppointment(id: $id) { appointment { id status } error { code message } } }`;

export const AUDIT = `{ phiAccessLog(first: 20) { id actorId patientId field at } }`;

export const REASON_TEXT: Record<string, string> = {
  INACTIVE: "Not taking patients",
  NOT_LICENSED_IN_STATE: "No licence in the patient's state",
  LICENSE_EXPIRED: "Licence expires before any open slot",
  MINOR_NOT_TREATED: "Sees adults only; patient is under 18",
  OUT_OF_NETWORK: "Out of network for the patient's plan",
  SELF_PAY_NOT_ACCEPTED: "Does not take self-pay",
  NO_OPEN_SLOTS: "No open slots in this window",
};

export const ERROR_TEXT: Record<string, string> = {
  SLOT_TAKEN: "Someone booked that time a moment ago. Pick another slot.",
  PATIENT_DOUBLE_BOOKED: "You already have a visit at that time.",
  SLOT_NOT_OFFERED: "That time is no longer offered.",
  NOT_ELIGIBLE: "This provider can't see you at that time.",
  IDEMPOTENCY_KEY_REUSED: "Something went wrong with that request. Try again.",
};

export function dayKey(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

export function fmtDay(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" }).format(new Date(iso));
}

export function fmtTime(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

export function fmtZone(timeZone: string, at = new Date()) {
  return (
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" }).formatToParts(at).find((p) => p.type === "timeZoneName")
      ?.value ?? timeZone
  );
}
