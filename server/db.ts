import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";

export const SCHEMA = /* sql */ `
create extension if not exists btree_gist;

create table payer (
  id   text primary key,
  name text not null
);

create table provider (
  id               text primary key,
  name             text not null,
  credential       text not null,
  timezone         text not null,
  treats_children  boolean not null default false,
  accepts_self_pay boolean not null default true,
  active           boolean not null default true
);

create table provider_license (
  provider_id text not null references provider(id),
  state       char(2) not null,
  expires_on  date not null,
  primary key (provider_id, state)
);

create table provider_network (
  provider_id text not null references provider(id),
  payer_id    text not null references payer(id),
  primary key (provider_id, payer_id)
);

-- Weekly hours in the provider's own time zone. weekday is ISO (1 = Monday).
create table availability (
  id           serial primary key,
  provider_id  text not null references provider(id),
  weekday      smallint not null check (weekday between 1 and 7),
  start_minute int not null check (start_minute >= 0),
  end_minute   int not null check (end_minute <= 1440),
  check (end_minute > start_minute)
);

create table time_off (
  id          serial primary key,
  provider_id text not null references provider(id),
  during      tstzrange not null
);

create table patient (
  id            text primary key,
  name          text not null,
  date_of_birth date not null,
  state         char(2) not null,
  timezone      text not null,
  payer_id      text references payer(id),
  member_id     text,
  check ((payer_id is null) = (member_id is null))
);

create table app_user (
  id           text primary key,
  display_name text not null,
  role         text not null check (role in ('PATIENT', 'PROVIDER', 'COORDINATOR')),
  patient_id   text references patient(id),
  provider_id  text references provider(id),
  check ((role = 'PATIENT') = (patient_id is not null)),
  check ((role = 'PROVIDER') = (provider_id is not null))
);

create table appointment (
  id                 uuid primary key default gen_random_uuid(),
  provider_id        text not null references provider(id),
  patient_id         text not null references patient(id),
  during             tstzrange not null check (not isempty(during)),
  status             text not null default 'BOOKED' check (status in ('BOOKED', 'CANCELLED')),
  payment            text not null check (payment in ('INSURANCE', 'SELF_PAY')),
  booked_by          text not null references app_user(id),
  client_mutation_id text not null,
  created_at         timestamptz not null default now(),
  cancelled_at       timestamptz,
  unique (booked_by, client_mutation_id),
  -- The database, not the resolver, is what makes double booking impossible.
  constraint appointment_provider_overlap exclude using gist (provider_id with =, during with &&) where (status = 'BOOKED'),
  constraint appointment_patient_overlap  exclude using gist (patient_id with =, during with &&) where (status = 'BOOKED')
);

create index appointment_patient_idx on appointment (patient_id, lower(during));

-- Every read of protected patient fields by someone other than the patient.
create table phi_access_log (
  id         bigserial primary key,
  actor_id   text not null references app_user(id),
  patient_id text not null references patient(id),
  field      text not null,
  at         timestamptz not null default now()
);
`;

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  /** Number of statements sent since creation; tests use it to prove batching. */
  readonly count: number;
  close(): Promise<void>;
}

export async function openDb(dataDir?: string): Promise<Db> {
  const pg = await PGlite.create({ dataDir, extensions: { btree_gist } });
  const fresh = (await pg.query(`select to_regclass('public.provider') as t`)).rows[0] as { t: string | null };
  if (!fresh.t) await pg.exec(SCHEMA);
  let count = 0;
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      count++;
      return (await pg.query<T>(sql, params)).rows;
    },
    async exec(sql: string) {
      count++;
      await pg.exec(sql);
    },
    get count() {
      return count;
    },
    close: () => pg.close(),
  };
}

export interface PgError {
  code?: string;
  constraint?: string;
}

export function pgError(e: unknown): PgError {
  return typeof e === "object" && e !== null ? (e as PgError) : {};
}
