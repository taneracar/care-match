import DataLoader from "dataloader";
import { GraphQLError } from "graphql";
import type { Db } from "./db.ts";
import type { Busy, WeeklyWindow } from "./slots.ts";

export type Role = "PATIENT" | "PROVIDER" | "COORDINATOR";

export interface Viewer {
  id: string;
  displayName: string;
  role: Role;
  patientId: string | null;
  providerId: string | null;
}

export interface ProviderRow {
  id: string;
  name: string;
  credential: string;
  timezone: string;
  treats_children: boolean;
  accepts_self_pay: boolean;
  active: boolean;
}

export interface PatientRow {
  id: string;
  name: string;
  date_of_birth: string;
  state: string;
  timezone: string;
  payer_id: string | null;
  member_id: string | null;
}

export interface Ctx {
  db: Db;
  viewer: Viewer | null;
  now: () => Date;
  loaders: ReturnType<typeof createLoaders>;
}

function group<K, V>(keys: readonly K[], rows: V[], keyOf: (r: V) => K): V[][] {
  const m = new Map<K, V[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return keys.map((k) => m.get(k) ?? []);
}

function byId<V extends { id: string }>(keys: readonly string[], rows: V[]): (V | null)[] {
  const m = new Map(rows.map((r) => [r.id, r]));
  return keys.map((k) => m.get(k) ?? null);
}

/** One set of loaders per request, so the cache never outlives the request (or crosses viewers). */
export function createLoaders(db: Db, viewer: Viewer | null) {
  const ids = (keys: readonly string[]) => [keys as string[]];
  return {
    provider: new DataLoader<string, ProviderRow | null>(async (keys) =>
      byId(keys, await db.query<ProviderRow>(`select * from provider where id = any($1)`, ids(keys))),
    ),
    patient: new DataLoader<string, PatientRow | null>(async (keys) =>
      byId(
        keys,
        await db.query<PatientRow>(
          `select id, name, to_char(date_of_birth, 'YYYY-MM-DD') as date_of_birth, state, timezone, payer_id, member_id
             from patient where id = any($1)`,
          ids(keys),
        ),
      ),
    ),
    payer: new DataLoader<string, { id: string; name: string } | null>(async (keys) =>
      byId(keys, await db.query<{ id: string; name: string }>(`select * from payer where id = any($1)`, ids(keys))),
    ),
    licenses: new DataLoader<string, { provider_id: string; state: string; expires_on: string }[]>(async (keys) =>
      group(
        keys,
        await db.query<{ provider_id: string; state: string; expires_on: string }>(
          `select provider_id, state, to_char(expires_on, 'YYYY-MM-DD') as expires_on
             from provider_license where provider_id = any($1) order by state`,
          ids(keys),
        ),
        (r) => r.provider_id,
      ),
    ),
    networks: new DataLoader<string, string[]>(async (keys) =>
      group(
        keys,
        await db.query<{ provider_id: string; payer_id: string }>(
          `select provider_id, payer_id from provider_network where provider_id = any($1) order by payer_id`,
          ids(keys),
        ),
        (r) => r.provider_id,
      ).map((rows) => rows.map((r) => r.payer_id)),
    ),
    windows: new DataLoader<string, WeeklyWindow[]>(async (keys) =>
      group(
        keys,
        await db.query<{ provider_id: string; weekday: number; start_minute: number; end_minute: number }>(
          `select provider_id, weekday, start_minute, end_minute from availability where provider_id = any($1)`,
          ids(keys),
        ),
        (r) => r.provider_id,
      ).map((rows) => rows.map((r) => ({ weekday: r.weekday, startMinute: r.start_minute, endMinute: r.end_minute }))),
    ),
    timeOff: new DataLoader<string, Busy[]>(async (keys) =>
      group(
        keys,
        await db.query<{ provider_id: string; start: Date; end: Date }>(
          `select provider_id, lower(during) as start, upper(during) as "end" from time_off where provider_id = any($1)`,
          ids(keys),
        ),
        (r) => r.provider_id,
      ).map((rows) => rows.map(({ start, end }) => ({ start, end }))),
    ),
    booked: new DataLoader<string, Busy[]>(async (keys) =>
      group(
        keys,
        await db.query<{ provider_id: string; start: Date; end: Date }>(
          `select provider_id, lower(during) as start, upper(during) as "end"
             from appointment where provider_id = any($1) and status = 'BOOKED'`,
          ids(keys),
        ),
        (r) => r.provider_id,
      ).map((rows) => rows.map(({ start, end }) => ({ start, end }))),
    ),
    /** Key: patient id. True when the viewing provider has ever had an appointment with that patient. */
    treatedByViewer: new DataLoader<string, boolean>(async (keys) => {
      if (!viewer?.providerId) return keys.map(() => false);
      const rows = await db.query<{ patient_id: string }>(
        `select distinct patient_id from appointment where provider_id = $1 and patient_id = any($2)`,
        [viewer.providerId, keys],
      );
      const set = new Set(rows.map((r) => r.patient_id));
      return keys.map((k) => set.has(k));
    }),
    /**
     * Key: "patientId|field". Writes the audit row and resolves only after the insert succeeds,
     * so a field is never returned if its access could not be recorded (fail closed).
     */
    phiAudit: new DataLoader<string, true>(async (keys) => {
      if (!viewer) throw new Error("audit without viewer");
      const pairs = keys.map((k) => k.split("|"));
      await db.query(
        `insert into phi_access_log (actor_id, patient_id, field)
         select $1, p, f from unnest($2::text[], $3::text[]) as t(p, f)`,
        [viewer.id, pairs.map((p) => p[0]), pairs.map((p) => p[1])],
      );
      return keys.map(() => true as const);
    }),
  };
}

export async function loadViewer(db: Db, userId: string | null): Promise<Viewer | null> {
  if (!userId) return null;
  const rows = await db.query<{ id: string; display_name: string; role: Role; patient_id: string | null; provider_id: string | null }>(
    `select id, display_name, role, patient_id, provider_id from app_user where id = $1`,
    [userId],
  );
  const u = rows[0];
  return u ? { id: u.id, displayName: u.display_name, role: u.role, patientId: u.patient_id, providerId: u.provider_id } : null;
}

export function requireViewer(ctx: Ctx): Viewer {
  if (!ctx.viewer) throw new GraphQLError("Sign in first.", { extensions: { code: "UNAUTHENTICATED" } });
  return ctx.viewer;
}

export function forbidden(message = "Not allowed."): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "FORBIDDEN" } });
}

export function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

/** Who may see that a patient exists at all (name, state). */
export async function canSeePatient(ctx: Ctx, patientId: string): Promise<boolean> {
  const v = ctx.viewer;
  if (!v) return false;
  if (v.role === "COORDINATOR") return true;
  if (v.role === "PATIENT") return v.patientId === patientId;
  return ctx.loaders.treatedByViewer.load(patientId);
}

export type PhiField = "dateOfBirth" | "memberId";

/**
 * Minimum necessary: the patient sees everything about themself; a coordinator sees everything;
 * a treating provider sees the date of birth (clinically needed) but not the insurance member id.
 * Every read by someone other than the patient is written to phi_access_log before it is returned.
 */
export async function readPhi(ctx: Ctx, patientId: string, field: PhiField): Promise<boolean> {
  const v = ctx.viewer;
  if (!v) return false;
  if (v.role === "PATIENT") return v.patientId === patientId;
  const allowed =
    v.role === "COORDINATOR" || (field === "dateOfBirth" && (await ctx.loaders.treatedByViewer.load(patientId)));
  if (!allowed) return false;
  await ctx.loaders.phiAudit.load(`${patientId}|${field}`);
  return true;
}
