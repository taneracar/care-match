import { createApp } from "../server/app.ts";
import { openDb, type Db } from "../server/db.ts";
import { seed } from "../server/seed.ts";

export interface GqlResult<T = any> {
  data?: T;
  errors?: { message: string; path?: (string | number)[]; extensions?: { code?: string } }[];
}

export async function setup(opts: { now?: string; production?: boolean } = {}) {
  const db: Db = await openDb();
  await seed(db);
  let now = new Date(opts.now ?? "2026-03-02T17:00:00Z"); // a Monday, the week before US DST starts
  const app = createApp({ db, now: () => now, production: opts.production, logging: false });

  async function gql<T = any>(user: string | null, query: string, variables?: Record<string, unknown>): Promise<GqlResult<T>> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (user) headers["x-demo-user"] = user;
    const res = await app.fetch("http://test/graphql", { method: "POST", headers, body: JSON.stringify({ query, variables }) });
    return (await res.json()) as GqlResult<T>;
  }

  return {
    db,
    gql,
    setNow: (iso: string) => {
      now = new Date(iso);
    },
    close: () => db.close(),
  };
}

export const codes = (r: GqlResult) => (r.errors ?? []).map((e) => e.extensions?.code ?? e.message);

export const BOOK = /* GraphQL */ `
  mutation Book($input: BookAppointmentInput!) {
    bookAppointment(input: $input) {
      appointment { id startsAt endsAt status payment provider { id } }
      error { code message reasons }
    }
  }
`;

export const MATCHES = /* GraphQL */ `
  query Matches($patientId: ID!, $days: Int, $from: DateTime, $payment: Payment) {
    providerMatches(patientId: $patientId, days: $days, from: $from, payment: $payment) {
      payment
      matches { provider { id } slotCount slots(first: 50) { startsAt endsAt } }
      excluded { provider { id } reasons }
    }
  }
`;
