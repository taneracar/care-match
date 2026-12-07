// Starts the GraphQL API and the Vite dev server together; Ctrl+C stops both.
import { spawn } from "node:child_process";

const apiPort = process.env.API_PORT ?? "4100";
const env = { ...process.env, PORT: apiPort, API_PORT: apiPort };
const procs = [
  spawn(process.execPath, ["server/main.ts"], { stdio: "inherit", env }),
  spawn(process.execPath, ["node_modules/vite/bin/vite.js"], { stdio: "inherit", env }),
];
const stop = () => procs.forEach((p) => p.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
procs.forEach((p) => p.on("exit", (code) => { stop(); process.exitCode = code ?? 0; }));
