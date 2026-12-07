import { buildSchema, parse, specifiedRules, validate } from "graphql";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { depthLimit } from "../server/app.ts";
import { BOOK, codes, MATCHES, setup } from "./helpers.ts";

let t: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  t = await setup();
});
afterEach(async () => {
  await t.close();
});

// Clock: Monday 2026-03-02 17:00Z. Earliest bookable start is Tuesday 2026-03-03 17:00Z.
const TUE_9_PT = "2026-03-03T17:00:00.000Z"; // Okafor 09:00 PST, Lindqvist 10:00 MST
const book = (user: string, input: Record<string, unknown>) =>
  t.gql(user, BOOK, { input: { clientMutationId: crypto.randomUUID(), ...input } });

describe("auth", () => {
  it("returns a null viewer and UNAUTHENTICATED for everything else without a user", async () => {
    expect((await t.gql(null, `{ viewer { id } }`)).data).toEqual({ viewer: null });
    expect(codes(await t.gql(null, MATCHES, { patientId: "pt-maya" }))).toEqual(["UNAUTHENTICATED"]);
    expect(codes(await t.gql("u-nobody", `{ appointments { edges { cursor } } }`))).toEqual(["UNAUTHENTICATED"]);
  });

  it("lets a patient match only for themself and hides why others were excluded", async () => {
    const own = await t.gql("u-maya", MATCHES, { patientId: "pt-maya" });
    expect(own.errors).toBeUndefined();
    expect(own.data.providerMatches.excluded).toBeNull();
    expect(codes(await t.gql("u-maya", MATCHES, { patientId: "pt-sam" }))).toEqual(["FORBIDDEN"]);
    expect(codes(await t.gql("u-okafor", MATCHES, { patientId: "pt-maya" }))).toEqual(["FORBIDDEN"]);
  });

  it("returns null (not FORBIDDEN) for a patient the viewer may not see, so ids cannot be probed", async () => {
    const r = await t.gql("u-maya", `{ a: patient(id: "pt-sam") { id } b: patient(id: "pt-missing") { id } }`);
    expect(r).toEqual({ data: { a: null, b: null } });
    expect(codes(await t.gql("u-maya", `{ patients { id } }`))).toEqual(["FORBIDDEN"]);
  });
});

describe("matching over GraphQL", () => {
  it("gives the coordinator matches plus a reason for every excluded provider", async () => {
    const r = await t.gql("u-casey", MATCHES, { patientId: "pt-maya" });
    const m = r.data.providerMatches;
    expect(m.payment).toBe("INSURANCE");
    expect(m.matches.map((x: any) => x.provider.id).sort()).toEqual(["pr-chen", "pr-lindqvist", "pr-okafor", "pr-reyes"]);
    expect(m.excluded).toEqual([
      { provider: { id: "pr-ito" }, reasons: ["NOT_LICENSED_IN_STATE", "OUT_OF_NETWORK"] },
      { provider: { id: "pr-haddad" }, reasons: ["OUT_OF_NETWORK"] },
      { provider: { id: "pr-novak" }, reasons: ["INACTIVE"] },
    ]);
    const first = m.matches[0].slots[0].startsAt;
    expect(first).toBe(TUE_9_PT);
  });

  it("rejects out-of-range arguments and DateTimes without an offset", async () => {
    expect(codes(await t.gql("u-maya", MATCHES, { patientId: "pt-maya", days: 61 }))).toEqual(["BAD_USER_INPUT"]);
    const deep = await t.gql("u-maya", `{ providerMatches(patientId: "pt-maya") { matches { slots(first: 51) { startsAt } } } }`);
    expect(codes(deep)).toContain("BAD_USER_INPUT");
    const local = await t.gql("u-maya", MATCHES, { patientId: "pt-maya", from: "2026-03-08T10:00" });
    expect(local.errors?.[0].message).toMatch(/offset/);
  });
});

describe("booking", () => {
  it("books an offered slot and removes it from everyone's matches", async () => {
    const r = await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT });
    expect(r.data.bookAppointment.error).toBeNull();
    expect(r.data.bookAppointment.appointment).toMatchObject({
      startsAt: TUE_9_PT,
      endsAt: "2026-03-03T18:00:00.000Z",
      status: "BOOKED",
      payment: "INSURANCE",
    });
    const sam = await t.gql("u-sam", MATCHES, { patientId: "pt-sam" });
    const okafor = sam.data.providerMatches.matches.find((x: any) => x.provider.id === "pr-okafor");
    expect(okafor.slots.map((s: any) => s.startsAt)).not.toContain(TUE_9_PT);
  });

  it("hides the patient's own booked hours with every other provider too", async () => {
    await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT });
    const r = await t.gql("u-maya", MATCHES, { patientId: "pt-maya" });
    const lindqvist = r.data.providerMatches.matches.find((x: any) => x.provider.id === "pr-lindqvist");
    expect(lindqvist.slots.map((s: any) => s.startsAt)).not.toContain(TUE_9_PT);
  });

  it("is idempotent per clientMutationId and refuses to reuse one for a different booking", async () => {
    const input = { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT, clientMutationId: "tap-1" };
    const a = await t.gql("u-maya", BOOK, { input });
    const b = await t.gql("u-maya", BOOK, { input });
    expect(b.data.bookAppointment.appointment.id).toBe(a.data.bookAppointment.appointment.id);
    const c = await t.gql("u-maya", BOOK, { input: { ...input, startsAt: "2026-03-03T18:00:00Z" } });
    expect(c.data.bookAppointment.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    const n = await t.db.query<{ n: number }>(`select count(*)::int as n from appointment`);
    expect(n[0].n).toBe(1);
  });

  it("lets exactly one of two racing patients win a slot (database exclusion constraint)", async () => {
    const [maya, sam] = await Promise.all([
      book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT }),
      book("u-sam", { patientId: "pt-sam", providerId: "pr-okafor", startsAt: TUE_9_PT }),
    ]);
    const outcomes = [maya, sam].map((r) => r.data.bookAppointment.error?.code ?? "BOOKED").sort();
    expect(outcomes).toEqual(["BOOKED", "SLOT_TAKEN"]);
    expect(sam.data.bookAppointment.appointment?.payment ?? "SELF_PAY").toBe("SELF_PAY");
  });

  it("stops a patient from holding two overlapping visits with different providers", async () => {
    await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT });
    const r = await book("u-maya", { patientId: "pt-maya", providerId: "pr-lindqvist", startsAt: TUE_9_PT });
    expect(r.data.bookAppointment.error.code).toBe("PATIENT_DOUBLE_BOOKED");
  });

  it("re-checks the offer on the server: hours, grid, lead time and horizon", async () => {
    const at = (startsAt: string) => book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt });
    const code = async (s: string) => (await at(s)).data.bookAppointment.error?.code;
    expect(await code("2026-03-04T03:00:00Z")).toBe("SLOT_NOT_OFFERED"); // 19:00 PST, outside hours
    expect(await code("2026-03-03T17:30:00Z")).toBe("SLOT_NOT_OFFERED"); // off the hourly grid
    expect(await code("2026-03-02T18:00:00Z")).toBe("SLOT_NOT_OFFERED"); // within 24 h
    expect(await code("2026-05-04T16:00:00Z")).toBe("SLOT_NOT_OFFERED"); // > 60 days out
  });

  it("refuses providers who cannot see this patient and says why", async () => {
    const net = await book("u-maya", { patientId: "pt-maya", providerId: "pr-haddad", startsAt: "2026-03-03T14:00:00Z" });
    expect(net.data.bookAppointment.error).toMatchObject({ code: "NOT_ELIGIBLE", reasons: ["OUT_OF_NETWORK"] });
    const teen = await book("u-riley", { patientId: "pt-riley", providerId: "pr-okafor", startsAt: TUE_9_PT });
    expect(teen.data.bookAppointment.error).toMatchObject({ code: "NOT_ELIGIBLE", reasons: ["MINOR_NOT_TREATED"] });
  });

  it("only lets a patient book for themself", async () => {
    const r = await book("u-maya", { patientId: "pt-sam", providerId: "pr-okafor", startsAt: TUE_9_PT });
    expect(codes(r)).toEqual(["FORBIDDEN"]);
  });
});

describe("cancelling", () => {
  const CANCEL = `mutation($id: ID!) { cancelAppointment(id: $id) { appointment { id status } error { code } } }`;

  it("frees the slot for someone else, and repeats harmlessly", async () => {
    const id = (await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT })).data.bookAppointment
      .appointment.id;
    const c = await t.gql("u-maya", CANCEL, { id });
    expect(c.data.cancelAppointment.appointment.status).toBe("CANCELLED");
    expect((await t.gql("u-maya", CANCEL, { id })).data.cancelAppointment.error).toBeNull();
    const sam = await book("u-sam", { patientId: "pt-sam", providerId: "pr-okafor", startsAt: TUE_9_PT });
    expect(sam.data.bookAppointment.error).toBeNull();
  });

  it("answers NOT_FOUND for someone else's appointment and TOO_LATE once it has started", async () => {
    const id = (await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT })).data.bookAppointment
      .appointment.id;
    expect((await t.gql("u-sam", CANCEL, { id })).data.cancelAppointment.error.code).toBe("NOT_FOUND");
    expect((await t.gql("u-reyes", CANCEL, { id })).data.cancelAppointment.error.code).toBe("NOT_FOUND");
    expect((await t.gql("u-maya", CANCEL, { id: "not-a-uuid" })).data.cancelAppointment.error.code).toBe("NOT_FOUND");
    t.setNow("2026-03-03T17:05:00Z");
    expect((await t.gql("u-maya", CANCEL, { id })).data.cancelAppointment.error.code).toBe("TOO_LATE");
  });
});

describe("protected health information", () => {
  const audit = async () => (await t.db.query<{ n: number }>(`select count(*)::int as n from phi_access_log`))[0].n;

  it("gives a treating provider the date of birth but not the member id, and audits the read", async () => {
    await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT });
    const r = await t.gql("u-okafor", `{ patient(id: "pt-maya") { name dateOfBirth memberId } }`);
    expect(r.data.patient).toEqual({ name: "Maya Torres", dateOfBirth: "1991-04-12", memberId: null });
    expect(r.errors?.map((e) => [e.path?.join("."), e.extensions?.code])).toEqual([["patient.memberId", "FORBIDDEN"]]);
    const log = await t.db.query(`select actor_id, patient_id, field from phi_access_log`);
    expect(log).toEqual([{ actor_id: "u-okafor", patient_id: "pt-maya", field: "dateOfBirth" }]);
  });

  it("shows a provider nothing about patients they have never seen", async () => {
    const r = await t.gql("u-reyes", `{ patient(id: "pt-maya") { name } }`);
    expect(r.data.patient).toBeNull();
    expect(await audit()).toBe(0);
  });

  it("audits coordinator reads once per patient and field per request, and never the patient's own reads", async () => {
    await t.gql("u-maya", `{ patient(id: "pt-maya") { dateOfBirth memberId } }`);
    expect(await audit()).toBe(0);
    const r = await t.gql(
      "u-casey",
      `{ a: patient(id: "pt-maya") { dateOfBirth memberId } b: patient(id: "pt-maya") { dateOfBirth } patients { name } }`,
    );
    expect(r.data.a).toEqual({ dateOfBirth: "1991-04-12", memberId: "HHP-4471902" });
    expect(await audit()).toBe(2);
    const log = await t.gql("u-casey", `{ phiAccessLog { actorId patientId field } }`);
    expect(log.data.phiAccessLog.map((e: any) => e.field).sort()).toEqual(["dateOfBirth", "memberId"]);
    expect(codes(await t.gql("u-okafor", `{ phiAccessLog { id } }`))).toEqual(["FORBIDDEN"]);
  });

  it("hides the patient on an appointment from nobody who can see the appointment", async () => {
    await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: TUE_9_PT });
    const q = `{ appointments { edges { node { provider { id } patient { name } } } } }`;
    expect((await t.gql("u-okafor", q)).data.appointments.edges[0].node.patient).toEqual({ name: "Maya Torres" });
    expect((await t.gql("u-reyes", q)).data.appointments.edges).toEqual([]);
    expect((await t.gql("u-sam", q)).data.appointments.edges).toEqual([]);
  });
});

describe("appointments connection", () => {
  it("pages with an opaque cursor without gaps or repeats", async () => {
    for (const h of ["17", "18", "19"]) {
      await book("u-maya", { patientId: "pt-maya", providerId: "pr-okafor", startsAt: `2026-03-03T${h}:00:00Z` });
    }
    const q = `query($after: String) { appointments(first: 2, after: $after) {
      edges { cursor node { startsAt } } pageInfo { hasNextPage endCursor } } }`;
    const p1 = (await t.gql("u-maya", q)).data.appointments;
    expect(p1.edges.map((e: any) => e.node.startsAt)).toEqual(["2026-03-03T17:00:00.000Z", "2026-03-03T18:00:00.000Z"]);
    expect(p1.pageInfo.hasNextPage).toBe(true);
    const p2 = (await t.gql("u-maya", q, { after: p1.pageInfo.endCursor })).data.appointments;
    expect(p2.edges.map((e: any) => e.node.startsAt)).toEqual(["2026-03-03T19:00:00.000Z"]);
    expect(p2.pageInfo).toEqual({ hasNextPage: false, endCursor: p2.edges[0].cursor });
    expect(codes(await t.gql("u-maya", q, { after: "garbage" }))).toEqual(["BAD_USER_INPUT"]);
  });
});

describe("query cost guards", () => {
  it("batches nested lookups: the statement count does not grow with the number of providers", async () => {
    const q = `{ providerMatches(patientId: "pt-maya") { matches { provider { name licenses { state } payers { name } } }
      excluded { provider { name licenses { state } payers { name } } } } }`;
    const run = async () => {
      const before = t.db.count;
      const r = await t.gql("u-casey", q);
      expect(r.errors).toBeUndefined();
      return t.db.count - before;
    };
    const small = await run();
    await t.db.exec(`
      insert into provider (id, name, credential, timezone)
        select 'extra-' || i, 'Dr. Extra ' || i, 'MD', 'America/Los_Angeles' from generate_series(1, 25) i;
      insert into provider_license select 'extra-' || i, 'CA', '2030-01-01' from generate_series(1, 25) i;
      insert into provider_network select 'extra-' || i, 'harbor' from generate_series(1, 25) i;
      insert into availability (provider_id, weekday, start_minute, end_minute)
        select 'extra-' || i, 2, 540, 600 from generate_series(1, 25) i;`);
    const big = await run();
    expect(big).toBe(small);
    expect(small).toBeLessThanOrEqual(12);
  });

  it("rejects queries deeper than the limit, following fragments", () => {
    // The real schema has no cycles today; this guards the day one is added.
    const cyclic = buildSchema(`type Node { id: ID, child: Node } type Query { root: Node }`);
    const deep = parse(`{ root { child { child { ...F } } } } fragment F on Node { child { child { child { child { child { id } } } } } }`);
    const errs = validate(cyclic, deep, [...specifiedRules, depthLimit(8)]);
    expect(errs.map((e) => e.message)).toEqual(["Query depth 9 exceeds the limit of 8."]);
    const ok = parse(`{ root { child { child { id } } } }`);
    expect(validate(cyclic, ok, [...specifiedRules, depthLimit(8)])).toEqual([]);
  });

  it("turns off introspection in production mode", async () => {
    const prod = await setup({ production: true });
    const r = await prod.gql("u-maya", `{ __schema { types { name } } }`);
    expect(r.errors?.[0].message).toMatch(/introspection/i);
    await prod.close();
  });
});
