import { GraphQLError, GraphQLScalarType, Kind } from "graphql";
import { createSchema } from "graphql-yoga";
import { pgError } from "./db.ts";
import {
  badInput,
  canSeePatient,
  forbidden,
  readPhi,
  requireViewer,
  type Ctx,
  type PatientRow,
  type ProviderRow,
} from "./context.ts";
import { checkSlot, defaultPayment, evaluate, rank, type MatchPatient, type MatchProvider, type Payment } from "./match.ts";
import { SLOT_MINUTES, type Slot } from "./slots.ts";

export const MAX_DAYS = 60;
export const MAX_PAGE = 50;

export const typeDefs = /* GraphQL */ `
  "An instant, as an ISO-8601 string in UTC."
  scalar DateTime

  enum Role { PATIENT PROVIDER COORDINATOR }
  enum Payment { INSURANCE SELF_PAY }
  enum AppointmentStatus { BOOKED CANCELLED }
  enum ExclusionReason {
    INACTIVE
    NOT_LICENSED_IN_STATE
    LICENSE_EXPIRED
    MINOR_NOT_TREATED
    OUT_OF_NETWORK
    SELF_PAY_NOT_ACCEPTED
    NO_OPEN_SLOTS
  }

  type User {
    id: ID!
    displayName: String!
    role: Role!
    patient: Patient
    provider: Provider
  }

  type Payer { id: ID!  name: String! }
  type License { state: String!  expiresOn: String! }

  type Patient {
    id: ID!
    name: String!
    state: String!
    timezone: String!
    "Protected. Null (with a FORBIDDEN error) when the viewer may not read it. Reads by others are audited."
    dateOfBirth: String
    "Protected. Only the patient and coordinators. Reads by others are audited."
    memberId: String
    payer: Payer
  }

  type Provider {
    id: ID!
    name: String!
    credential: String!
    timezone: String!
    treatsChildren: Boolean!
    acceptsSelfPay: Boolean!
    licenses: [License!]!
    payers: [Payer!]!
  }

  type Slot { startsAt: DateTime!  endsAt: DateTime! }

  type ProviderMatch {
    provider: Provider!
    payment: Payment!
    slotCount: Int!
    slots(first: Int = 6): [Slot!]!
  }

  type Exclusion { provider: Provider!  reasons: [ExclusionReason!]! }

  type MatchResult {
    patient: Patient!
    from: DateTime!
    days: Int!
    payment: Payment!
    matches: [ProviderMatch!]!
    "Why each other provider was left out. Coordinators only; null for everyone else."
    excluded: [Exclusion!]
  }

  type Appointment {
    id: ID!
    startsAt: DateTime!
    endsAt: DateTime!
    status: AppointmentStatus!
    payment: Payment!
    provider: Provider!
    patient: Patient
  }

  type AppointmentEdge { cursor: String!  node: Appointment! }
  type PageInfo { hasNextPage: Boolean!  endCursor: String }
  type AppointmentConnection { edges: [AppointmentEdge!]!  pageInfo: PageInfo! }

  type AuditEntry { id: ID!  actorId: ID!  patientId: ID!  field: String!  at: DateTime! }

  type Query {
    viewer: User
    patient(id: ID!): Patient
    "Coordinators only."
    patients: [Patient!]!
    providerMatches(patientId: ID!, from: DateTime, days: Int = 14, payment: Payment): MatchResult!
    "Upcoming appointments the viewer may see, soonest first."
    appointments(first: Int = 20, after: String, includeCancelled: Boolean = false): AppointmentConnection!
    "Coordinators only."
    phiAccessLog(first: Int = 50): [AuditEntry!]!
  }

  input BookAppointmentInput {
    patientId: ID!
    providerId: ID!
    startsAt: DateTime!
    payment: Payment
    "Retrying with the same id returns the first result instead of booking twice."
    clientMutationId: String!
  }

  type UserError { code: String!  message: String!  reasons: [ExclusionReason!] }
  type AppointmentPayload { appointment: Appointment  error: UserError }

  type Mutation {
    bookAppointment(input: BookAppointmentInput!): AppointmentPayload!
    cancelAppointment(id: ID!): AppointmentPayload!
  }
`;

const DateTimeScalar = new GraphQLScalarType({
  name: "DateTime",
  serialize: (v) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString()),
  parseValue: (v) => parseInstant(v),
  parseLiteral: (ast) => {
    if (ast.kind !== Kind.STRING) throw new GraphQLError("DateTime must be a string.");
    return parseInstant(ast.value);
  },
});

/** Requires an explicit offset so "2026-03-08T10:00" can never be read in the server's own zone. */
function parseInstant(v: unknown): Date {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    throw new GraphQLError("DateTime must be ISO-8601 with an offset, e.g. 2026-12-08T17:00:00Z.");
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new GraphQLError("Invalid DateTime.");
  return d;
}

interface AppointmentRow {
  id: string;
  provider_id: string;
  patient_id: string;
  starts_at: Date;
  ends_at: Date;
  status: "BOOKED" | "CANCELLED";
  payment: Payment;
  booked_by: string;
  client_mutation_id: string;
}

const APPOINTMENT_COLS = `id, provider_id, patient_id, lower(during) as starts_at, upper(during) as ends_at,
  status, payment, booked_by, client_mutation_id`;

interface MatchParent {
  provider: ProviderRow;
  payment: Payment;
  slots: Slot[];
}

async function toMatchProvider(ctx: Ctx, p: ProviderRow, withBookings: boolean): Promise<MatchProvider> {
  const [licenses, networks, windows, timeOff, booked] = await Promise.all([
    ctx.loaders.licenses.load(p.id),
    ctx.loaders.networks.load(p.id),
    ctx.loaders.windows.load(p.id),
    ctx.loaders.timeOff.load(p.id),
    withBookings ? ctx.loaders.booked.load(p.id) : Promise.resolve([]),
  ]);
  return {
    id: p.id,
    name: p.name,
    timezone: p.timezone,
    active: p.active,
    treatsChildren: p.treats_children,
    acceptsSelfPay: p.accepts_self_pay,
    licenses: new Map(licenses.map((l) => [l.state.trim(), l.expires_on])),
    networks: new Set(networks),
    windows,
    busy: [...timeOff, ...booked],
  };
}

function toMatchPatient(p: PatientRow): MatchPatient {
  return { id: p.id, state: p.state.trim(), timezone: p.timezone, dateOfBirth: p.date_of_birth, payerId: p.payer_id };
}

function pageSize(first: number, max = MAX_PAGE): number {
  if (!Number.isInteger(first) || first < 1 || first > max) throw badInput(`first must be between 1 and ${max}.`);
  return first;
}

const encodeCursor = (r: AppointmentRow) => Buffer.from(`${r.starts_at.toISOString()}|${r.id}`).toString("base64url");
function decodeCursor(c: string): [string, string] {
  const [at, id] = Buffer.from(c, "base64url").toString().split("|");
  if (!at || !id || Number.isNaN(Date.parse(at))) throw badInput("Bad cursor.");
  return [at, id];
}

async function canSeeAppointment(ctx: Ctx, a: AppointmentRow): Promise<boolean> {
  const v = ctx.viewer;
  if (!v) return false;
  if (v.role === "COORDINATOR") return true;
  if (v.role === "PATIENT") return v.patientId === a.patient_id;
  return v.providerId === a.provider_id;
}

function userError(code: string, message: string, reasons?: string[]) {
  return { appointment: null, error: { code, message, reasons: reasons ?? null } };
}

export const resolvers = {
  DateTime: DateTimeScalar,

  Query: {
    viewer: (_: unknown, __: unknown, ctx: Ctx) => ctx.viewer,

    patient: async (_: unknown, { id }: { id: string }, ctx: Ctx) => {
      requireViewer(ctx);
      // Null, not FORBIDDEN, so a caller cannot probe which ids exist.
      if (!(await canSeePatient(ctx, id))) return null;
      return ctx.loaders.patient.load(id);
    },

    patients: async (_: unknown, __: unknown, ctx: Ctx) => {
      if (requireViewer(ctx).role !== "COORDINATOR") throw forbidden();
      const rows = await ctx.db.query<{ id: string }>(`select id from patient order by name`);
      return (await ctx.loaders.patient.loadMany(rows.map((r) => r.id))).filter(Boolean);
    },

    providerMatches: async (
      _: unknown,
      args: { patientId: string; from?: Date | null; days: number; payment?: Payment | null },
      ctx: Ctx,
    ) => {
      const v = requireViewer(ctx);
      if (!(v.role === "COORDINATOR" || (v.role === "PATIENT" && v.patientId === args.patientId))) throw forbidden();
      if (!Number.isInteger(args.days) || args.days < 1 || args.days > MAX_DAYS) {
        throw badInput(`days must be between 1 and ${MAX_DAYS}.`);
      }
      const patient = await ctx.loaders.patient.load(args.patientId);
      if (!patient) throw new GraphQLError("No such patient.", { extensions: { code: "NOT_FOUND" } });
      const mp = toMatchPatient(patient);
      const payment = args.payment ?? defaultPayment(mp);
      const now = ctx.now();
      const from = args.from ?? now;

      const rows = await ctx.db.query<ProviderRow>(`select * from provider order by name`);
      rows.forEach((r) => ctx.loaders.provider.prime(r.id, r));
      // The patient's own bookings block those hours with every provider (they would fail on
      // the patient-overlap constraint anyway, so offering them would only produce an error).
      const own = await ctx.db.query<{ start: Date; end: Date }>(
        `select lower(during) as start, upper(during) as "end" from appointment
          where patient_id = $1 and status = 'BOOKED' and upper(during) > $2`,
        [patient.id, now],
      );
      const providers = (await Promise.all(rows.map((r) => toMatchProvider(ctx, r, true)))).map((p) => ({
        ...p,
        busy: [...p.busy, ...own],
      }));
      const { matches, excluded } = rank(providers.map((p) => evaluate(mp, p, { from, days: args.days, now }, payment)));
      const byId = new Map(rows.map((r) => [r.id, r]));
      return {
        patient,
        from,
        days: args.days,
        payment,
        matches: matches.map((m) => ({ provider: byId.get(m.provider.id)!, payment: m.payment, slots: m.slots })),
        excluded:
          v.role === "COORDINATOR"
            ? excluded.map((e) => ({ provider: byId.get(e.provider.id)!, reasons: e.reasons }))
            : null,
      };
    },

    appointments: async (
      _: unknown,
      args: { first: number; after?: string | null; includeCancelled: boolean },
      ctx: Ctx,
    ) => {
      const v = requireViewer(ctx);
      const first = pageSize(args.first);
      const where: string[] = [`upper(during) > $1`];
      const params: unknown[] = [ctx.now()];
      if (!args.includeCancelled) where.push(`status = 'BOOKED'`);
      if (v.role === "PATIENT") {
        params.push(v.patientId);
        where.push(`patient_id = $${params.length}`);
      } else if (v.role === "PROVIDER") {
        params.push(v.providerId);
        where.push(`provider_id = $${params.length}`);
      }
      if (args.after) {
        const [at, id] = decodeCursor(args.after);
        params.push(at, id);
        where.push(`(lower(during), id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
      }
      params.push(first + 1);
      const rows = await ctx.db.query<AppointmentRow>(
        `select ${APPOINTMENT_COLS} from appointment where ${where.join(" and ")}
         order by lower(during), id limit $${params.length}`,
        params,
      );
      const page = rows.slice(0, first);
      return {
        edges: page.map((r) => ({ cursor: encodeCursor(r), node: r })),
        pageInfo: { hasNextPage: rows.length > first, endCursor: page.length ? encodeCursor(page[page.length - 1]) : null },
      };
    },

    phiAccessLog: async (_: unknown, { first }: { first: number }, ctx: Ctx) => {
      if (requireViewer(ctx).role !== "COORDINATOR") throw forbidden();
      const rows = await ctx.db.query<{ id: string; actor_id: string; patient_id: string; field: string; at: Date }>(
        `select id::text, actor_id, patient_id, field, at from phi_access_log order by id desc limit $1`,
        [pageSize(first, 200)],
      );
      return rows.map((r) => ({ id: r.id, actorId: r.actor_id, patientId: r.patient_id, field: r.field, at: r.at }));
    },
  },

  Mutation: {
    bookAppointment: async (
      _: unknown,
      { input }: { input: { patientId: string; providerId: string; startsAt: Date; payment?: Payment | null; clientMutationId: string } },
      ctx: Ctx,
    ) => {
      const v = requireViewer(ctx);
      if (!(v.role === "COORDINATOR" || (v.role === "PATIENT" && v.patientId === input.patientId))) throw forbidden();
      if (!input.clientMutationId || input.clientMutationId.length > 100) throw badInput("clientMutationId is required (max 100 chars).");

      const replay = async () => {
        const prior = (
          await ctx.db.query<AppointmentRow>(
            `select ${APPOINTMENT_COLS} from appointment where booked_by = $1 and client_mutation_id = $2`,
            [v.id, input.clientMutationId],
          )
        )[0];
        if (!prior) return null;
        const same =
          prior.patient_id === input.patientId &&
          prior.provider_id === input.providerId &&
          prior.starts_at.getTime() === input.startsAt.getTime();
        return same
          ? { appointment: prior, error: null }
          : userError("IDEMPOTENCY_KEY_REUSED", "This clientMutationId was already used for a different booking.");
      };
      const first = await replay();
      if (first) return first;

      const [patient, provider] = await Promise.all([
        ctx.loaders.patient.load(input.patientId),
        ctx.loaders.provider.load(input.providerId),
      ]);
      if (!patient || !provider) return userError("NOT_ELIGIBLE", "Unknown patient or provider.");
      const mp = toMatchPatient(patient);
      const payment = input.payment ?? defaultPayment(mp);
      const now = ctx.now();
      if (input.startsAt.getTime() > now.getTime() + MAX_DAYS * 86_400_000) {
        return userError("SLOT_NOT_OFFERED", `Bookings open ${MAX_DAYS} days ahead.`);
      }
      // Re-derive the offer on the server; the client's slot list is never trusted.
      const check = checkSlot(mp, await toMatchProvider(ctx, provider, false), input.startsAt, now, payment);
      if (!check.ok) {
        return check.code === "SLOT_NOT_OFFERED"
          ? userError("SLOT_NOT_OFFERED", "That time is not an open slot for this provider.")
          : userError("NOT_ELIGIBLE", "This provider cannot see the patient at that time.", check.reasons);
      }

      try {
        const rows = await ctx.db.query<AppointmentRow>(
          `insert into appointment (provider_id, patient_id, during, payment, booked_by, client_mutation_id)
           values ($1, $2, tstzrange($3, $4, '[)'), $5, $6, $7)
           returning ${APPOINTMENT_COLS}`,
          [
            input.providerId,
            input.patientId,
            input.startsAt,
            new Date(input.startsAt.getTime() + SLOT_MINUTES * 60_000),
            payment,
            v.id,
            input.clientMutationId,
          ],
        );
        return { appointment: rows[0], error: null };
      } catch (e) {
        const err = pgError(e);
        if (err.code === "23P01" && err.constraint === "appointment_provider_overlap") {
          return userError("SLOT_TAKEN", "Someone else just booked that time.");
        }
        if (err.code === "23P01" && err.constraint === "appointment_patient_overlap") {
          return userError("PATIENT_DOUBLE_BOOKED", "The patient already has an appointment at that time.");
        }
        if (err.code === "23505") {
          const again = await replay();
          if (again) return again;
        }
        throw e;
      }
    },

    cancelAppointment: async (_: unknown, { id }: { id: string }, ctx: Ctx) => {
      requireViewer(ctx);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return userError("NOT_FOUND", "No such appointment.");
      const a = (await ctx.db.query<AppointmentRow>(`select ${APPOINTMENT_COLS} from appointment where id = $1`, [id]))[0];
      if (!a || !(await canSeeAppointment(ctx, a))) return userError("NOT_FOUND", "No such appointment.");
      if (a.status === "CANCELLED") return { appointment: a, error: null };
      if (a.starts_at.getTime() <= ctx.now().getTime()) return userError("TOO_LATE", "Past appointments cannot be cancelled.");
      const rows = await ctx.db.query<AppointmentRow>(
        `update appointment set status = 'CANCELLED', cancelled_at = $2 where id = $1 and status = 'BOOKED'
         returning ${APPOINTMENT_COLS}`,
        [id, ctx.now()],
      );
      return { appointment: rows[0] ?? { ...a, status: "CANCELLED" }, error: null };
    },
  },

  User: {
    patient: (u: { patientId: string | null }, _: unknown, ctx: Ctx) => (u.patientId ? ctx.loaders.patient.load(u.patientId) : null),
    provider: (u: { providerId: string | null }, _: unknown, ctx: Ctx) =>
      u.providerId ? ctx.loaders.provider.load(u.providerId) : null,
  },

  Patient: {
    state: (p: PatientRow) => p.state.trim(),
    dateOfBirth: async (p: PatientRow, _: unknown, ctx: Ctx) => {
      if (!(await readPhi(ctx, p.id, "dateOfBirth"))) throw forbidden("Not allowed to read dateOfBirth.");
      return p.date_of_birth;
    },
    memberId: async (p: PatientRow, _: unknown, ctx: Ctx) => {
      if (!(await readPhi(ctx, p.id, "memberId"))) throw forbidden("Not allowed to read memberId.");
      return p.member_id;
    },
    payer: (p: PatientRow, _: unknown, ctx: Ctx) => (p.payer_id ? ctx.loaders.payer.load(p.payer_id) : null),
  },

  Provider: {
    treatsChildren: (p: ProviderRow) => p.treats_children,
    acceptsSelfPay: (p: ProviderRow) => p.accepts_self_pay,
    licenses: async (p: ProviderRow, _: unknown, ctx: Ctx) =>
      (await ctx.loaders.licenses.load(p.id)).map((l) => ({ state: l.state.trim(), expiresOn: l.expires_on })),
    payers: async (p: ProviderRow, _: unknown, ctx: Ctx) =>
      (await ctx.loaders.payer.loadMany(await ctx.loaders.networks.load(p.id))).filter(Boolean),
  },

  ProviderMatch: {
    slotCount: (m: MatchParent) => m.slots.length,
    slots: (m: MatchParent, { first }: { first: number }) =>
      m.slots.slice(0, pageSize(first)).map((s) => ({ startsAt: s.start, endsAt: s.end })),
  },

  Appointment: {
    startsAt: (a: AppointmentRow) => a.starts_at,
    endsAt: (a: AppointmentRow) => a.ends_at,
    provider: (a: AppointmentRow, _: unknown, ctx: Ctx) => ctx.loaders.provider.load(a.provider_id),
    patient: async (a: AppointmentRow, _: unknown, ctx: Ctx) =>
      (await canSeePatient(ctx, a.patient_id)) ? ctx.loaders.patient.load(a.patient_id) : null,
  },
};

export const schema = createSchema<Ctx>({ typeDefs, resolvers });
