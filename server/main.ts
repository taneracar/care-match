import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { openDb } from "./db.ts";
import { seed } from "./seed.ts";

const port = Number(process.env.PORT ?? 4100);
const production = process.env.NODE_ENV === "production";
if (production && process.env.ALLOW_DEMO_AUTH !== "1") {
  console.error("Refusing to start: demo header auth is not for production (set ALLOW_DEMO_AUTH=1 to override).");
  process.exit(1);
}

// In-memory by default so every start is a clean, seeded demo. DATA_DIR keeps data between runs.
const db = await openDb(process.env.DATA_DIR);
const seeded = (await db.query<{ n: number }>(`select count(*)::int as n from provider`))[0].n > 0;
if (!seeded) await seed(db);

// FAKE_NOW pins the clock's starting point (it still ticks) so demos and e2e runs see the same calendar.
const offset = process.env.FAKE_NOW ? Date.parse(process.env.FAKE_NOW) - Date.now() : 0;
if (Number.isNaN(offset)) throw new Error("FAKE_NOW must be an ISO-8601 instant");
if (offset && production) throw new Error("FAKE_NOW is for demos and tests only");
const yoga = createApp({ db, production, now: () => new Date(Date.now() + offset) });
createServer(yoga).listen(port, () => {
  console.log(`care-match API on http://localhost:${port}/graphql`);
});
