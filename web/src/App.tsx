import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  APPOINTMENTS,
  AUDIT,
  BOOK,
  CANCEL,
  dayKey,
  ERROR_TEXT,
  fmtDay,
  fmtTime,
  fmtZone,
  gql,
  MATCHES,
  PATIENTS,
  REASON_TEXT,
  VIEWER,
  type Appointment,
  type MatchResult,
  type PatientSummary,
  type Payment,
  type Viewer,
} from "./api.ts";

/** Mirrors the seeded app_user rows. Picking one is the demo's stand-in for signing in. */
export const DEMO_USERS = [
  { id: "u-maya", label: "Maya Torres · patient, CA, insured" },
  { id: "u-riley", label: "Riley Park · patient, CA, turns 18 on Dec 20" },
  { id: "u-jordan", label: "Jordan Blake · patient, TX, 17" },
  { id: "u-sam", label: "Sam Okonkwo · patient, AZ, self-pay" },
  { id: "u-casey", label: "Casey Nguyen · care coordinator" },
  { id: "u-okafor", label: "Dr. Ada Okafor · provider" },
  { id: "u-reyes", label: "Dr. Marisol Reyes · provider" },
];

function readStored(): string {
  try {
    return localStorage.getItem("care-match:user") ?? "u-maya";
  } catch {
    return "u-maya";
  }
}

export function App() {
  const [user, setUser] = useState(readStored);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    try {
      localStorage.setItem("care-match:user", user);
    } catch {
      /* storage blocked: the choice just isn't remembered */
    }
    setViewer(null);
    setError(null);
    gql<{ viewer: Viewer | null }>(user, VIEWER)
      .then((d) => setViewer(d.viewer))
      .catch((e: Error) => setError(e.message));
  }, [user]);

  return (
    <div className="shell">
      <header className="top">
        <div>
          <h1>care-match</h1>
          <p className="sub">Find a licensed, in-network psychiatric provider and book a first visit.</p>
        </div>
        <label className="who">
          <span>Demo sign-in (no real auth)</span>
          <select value={user} onChange={(e) => setUser(e.target.value)}>
            {DEMO_USERS.map((u) => (
              <option key={u.id} value={u.id}>
                {u.label}
              </option>
            ))}
          </select>
        </label>
      </header>
      <p className="banner">All people, plans and member numbers here are synthetic.</p>

      {error && <p className="error" role="alert">{error}</p>}
      {!viewer && !error && <p className="muted">Loading…</p>}
      {viewer?.role === "PATIENT" && viewer.patient && (
        <main>
          <Booker user={user} patient={viewer.patient} onBooked={refresh} version={version} />
          <Upcoming user={user} title="Your upcoming visits" version={version} onChange={refresh} tz={viewer.patient.timezone} />
        </main>
      )}
      {viewer?.role === "COORDINATOR" && <CoordinatorHome user={user} version={version} refresh={refresh} />}
      {viewer?.role === "PROVIDER" && viewer.provider && (
        <main>
          <Upcoming
            user={user}
            title={`Schedule · ${viewer.provider.name}`}
            version={version}
            onChange={refresh}
            tz={viewer.provider.timezone}
            showPatient
          />
          <p className="muted small">
            You see the date of birth of patients you treat. Each view is written to the PHI access log; insurance member ids stay
            hidden from providers.
          </p>
        </main>
      )}
    </div>
  );
}

function CoordinatorHome({ user, version, refresh }: { user: string; version: number; refresh: () => void }) {
  const [patients, setPatients] = useState<PatientSummary[]>([]);
  const [patientId, setPatientId] = useState("");
  useEffect(() => {
    gql<{ patients: PatientSummary[] }>(user, PATIENTS).then((d) => {
      setPatients(d.patients);
      setPatientId((cur) => cur || d.patients[0]?.id || "");
    });
  }, [user]);
  const patient = patients.find((p) => p.id === patientId);
  return (
    <main>
      <label className="field">
        <span>Booking for</span>
        <select value={patientId} onChange={(e) => setPatientId(e.target.value)}>
          {patients.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.state} · {p.payer?.name ?? "self-pay"}
            </option>
          ))}
        </select>
      </label>
      {patient && <Booker key={patient.id} user={user} patient={patient} onBooked={refresh} version={version} />}
      <Upcoming user={user} title="All upcoming visits" version={version} onChange={refresh} tz={patient?.timezone ?? "UTC"} showPatient />
      <AuditLog user={user} version={version} />
    </main>
  );
}

interface Picked {
  providerId: string;
  providerName: string;
  startsAt: string;
  clientMutationId: string;
}

export function Booker({
  user,
  patient,
  onBooked,
  version,
}: {
  user: string;
  patient: PatientSummary;
  onBooked: () => void;
  version: number;
}) {
  const [payment, setPayment] = useState<Payment>(patient.payer ? "INSURANCE" : "SELF_PAY");
  const [result, setResult] = useState<MatchResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const tz = patient.timezone;

  useEffect(() => {
    let live = true;
    setLoadError(null);
    gql<{ providerMatches: MatchResult }>(user, MATCHES, { patientId: patient.id, payment, days: 21 })
      .then((d) => live && setResult(d.providerMatches))
      .catch((e: Error) => live && setLoadError(e.message));
    return () => {
      live = false;
    };
  }, [user, patient.id, payment, version, reload]);

  async function confirm() {
    if (!picked) return;
    setBusy(true);
    setStatus(null);
    try {
      const d = await gql<{ bookAppointment: { appointment: { id: string } | null; error: { code: string; reasons: string[] | null } | null } }>(
        user,
        BOOK,
        {
          input: {
            patientId: patient.id,
            providerId: picked.providerId,
            startsAt: picked.startsAt,
            payment,
            clientMutationId: picked.clientMutationId,
          },
        },
      );
      const err = d.bookAppointment.error;
      if (err) {
        setStatus({ kind: "error", text: ERROR_TEXT[err.code] ?? err.code });
        setPicked(null);
        setReload((r) => r + 1);
      } else {
        setStatus({
          kind: "ok",
          text: `Booked with ${picked.providerName} on ${fmtDay(picked.startsAt, tz)} at ${fmtTime(picked.startsAt, tz)}.`,
        });
        setPicked(null);
        onBooked();
      }
    } catch (e) {
      // Network failure: keep the pick (and its clientMutationId) so "Book" again is a safe retry.
      setStatus({ kind: "error", text: e instanceof ApiError ? e.message : "Network error. Your retry will not double book." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="find-h">
      <div className="row">
        <h2 id="find-h">Providers for {patient.name}</h2>
        <fieldset className="toggle">
          <legend className="sr-only">Payment</legend>
          {(["INSURANCE", "SELF_PAY"] as const).map((p) => (
            <label key={p}>
              <input
                type="radio"
                name={`pay-${patient.id}`}
                value={p}
                checked={payment === p}
                disabled={p === "INSURANCE" && !patient.payer}
                onChange={() => {
                  setPayment(p);
                  setPicked(null);
                }}
              />
              {p === "INSURANCE" ? `Insurance${patient.payer ? ` (${patient.payer.name})` : ""}` : "Self-pay"}
            </label>
          ))}
        </fieldset>
      </div>
      <p className="muted small">
        Times are shown in {fmtZone(tz)} ({tz}). Next 3 weeks, first visits are 60 minutes.
      </p>

      <div aria-live="polite" className="status-slot">
        {status && <p className={status.kind === "ok" ? "ok" : "error"}>{status.text}</p>}
      </div>
      {loadError && <p className="error" role="alert">{loadError}</p>}
      {result && result.matches.length === 0 && <p className="empty">No provider matches yet. Try the other payment option.</p>}

      <ul className="cards">
        {result?.matches.map((m) => (
          <ProviderCard
            key={m.provider.id}
            match={m}
            tz={tz}
            picked={picked?.providerId === m.provider.id ? picked.startsAt : null}
            onPick={(startsAt) =>
              setPicked({ providerId: m.provider.id, providerName: m.provider.name, startsAt, clientMutationId: crypto.randomUUID() })
            }
          />
        ))}
      </ul>

      {picked && (
        <div className="confirm" role="region" aria-label="Confirm booking">
          <p>
            {picked.providerName} · {fmtDay(picked.startsAt, tz)}, {fmtTime(picked.startsAt, tz)} ·{" "}
            {payment === "INSURANCE" ? "insurance" : "self-pay"}
          </p>
          <div className="actions">
            <button type="button" className="ghost" onClick={() => setPicked(null)}>
              Change
            </button>
            <button type="button" className="primary" onClick={confirm} disabled={busy}>
              {busy ? "Booking…" : "Book visit"}
            </button>
          </div>
        </div>
      )}

      {result?.excluded && result.excluded.length > 0 && (
        <details className="excluded">
          <summary>Not a match ({result.excluded.length})</summary>
          <ul>
            {result.excluded.map((e) => (
              <li key={e.provider.id}>
                <strong>{e.provider.name}</strong>
                <span>{e.reasons.map((r) => REASON_TEXT[r] ?? r).join(" · ")}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function ProviderCard({
  match,
  tz,
  picked,
  onPick,
}: {
  match: MatchResult["matches"][number];
  tz: string;
  picked: string | null;
  onPick: (startsAt: string) => void;
}) {
  const days = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const s of match.slots) {
      const k = dayKey(s.startsAt, tz);
      m.set(k, [...(m.get(k) ?? []), s.startsAt]);
    }
    return [...m.entries()];
  }, [match.slots, tz]);
  const [day, setDay] = useState(0);
  const p = match.provider;
  const current = days[Math.min(day, days.length - 1)];

  return (
    <li className="card">
      <div className="card-head">
        <div>
          <h3>
            {p.name}, {p.credential}
          </h3>
          <p className="muted small">
            Licensed in {p.licenses.map((l) => l.state).join(", ")} · {match.slotCount} open slots
          </p>
        </div>
      </div>
      <div className="days" role="group" aria-label={`Days with openings for ${p.name}`}>
        {days.slice(0, 7).map(([k, list], i) => (
          <button key={k} type="button" className="day" aria-pressed={i === day} onClick={() => setDay(i)}>
            {fmtDay(list[0], tz)}
          </button>
        ))}
      </div>
      {current && (
        <div className="times" role="group" aria-label={`Times on ${fmtDay(current[1][0], tz)}`}>
          {current[1].map((s) => (
            <button key={s} type="button" className="time" aria-pressed={picked === s} onClick={() => onPick(s)}>
              {fmtTime(s, tz)}
            </button>
          ))}
        </div>
      )}
    </li>
  );
}

function Upcoming({
  user,
  title,
  version,
  onChange,
  tz,
  showPatient = false,
}: {
  user: string;
  title: string;
  version: number;
  onChange: () => void;
  tz: string;
  showPatient?: boolean;
}) {
  const [items, setItems] = useState<Appointment[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    gql<{ appointments: { edges: { node: Appointment }[] } }>(user, APPOINTMENTS).then((d) =>
      setItems(d.appointments.edges.map((e) => e.node)),
    );
  }, [user, version]);

  async function cancel(id: string) {
    const d = await gql<{ cancelAppointment: { error: { code: string; message: string } | null } }>(user, CANCEL, { id });
    setMessage(d.cancelAppointment.error ? d.cancelAppointment.error.message : "Visit cancelled.");
    onChange();
  }

  return (
    <section aria-labelledby="up-h">
      <h2 id="up-h">{title}</h2>
      <div aria-live="polite">{message && <p className="ok">{message}</p>}</div>
      {items && items.length === 0 && <p className="empty">Nothing booked yet.</p>}
      <ul className="visits">
        {items?.map((a) => {
          const zone = showPatient && a.patient ? a.patient.timezone : tz;
          return (
            <li key={a.id}>
              <div>
                <strong>
                  {fmtDay(a.startsAt, zone)}, {fmtTime(a.startsAt, zone)} <span className="muted">{fmtZone(zone, new Date(a.startsAt))}</span>
                </strong>
                <span className="muted small">
                  {a.provider.name}
                  {showPatient && a.patient && ` · ${a.patient.name}${a.patient.dateOfBirth ? ` (DOB ${a.patient.dateOfBirth})` : ""}`}
                  {" · "}
                  {a.payment === "INSURANCE" ? "insurance" : "self-pay"}
                </span>
              </div>
              <button type="button" className="ghost" onClick={() => cancel(a.id)}>
                Cancel
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function AuditLog({ user, version }: { user: string; version: number }) {
  const [rows, setRows] = useState<{ id: string; actorId: string; patientId: string; field: string; at: string }[]>([]);
  useEffect(() => {
    gql<{ phiAccessLog: typeof rows }>(user, AUDIT).then((d) => setRows(d.phiAccessLog));
  }, [user, version]);
  return (
    <section aria-labelledby="audit-h">
      <h2 id="audit-h">PHI access log</h2>
      <p className="muted small">Every read of a date of birth or member id by someone other than the patient. Latest 20.</p>
      {rows.length === 0 ? (
        <p className="empty">No reads yet.</p>
      ) : (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="PHI access log">
          <table>
            <thead>
              <tr>
                <th scope="col">When (UTC)</th>
                <th scope="col">Who</th>
                <th scope="col">Patient</th>
                <th scope="col">Field</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.at.slice(0, 19).replace("T", " ")}</td>
                  <td>{r.actorId}</td>
                  <td>{r.patientId}</td>
                  <td>{r.field}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
