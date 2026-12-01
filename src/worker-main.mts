// Worker-only entrypoint for split API/worker deployments.
// Scale with replicas and/or WORKERS; every process must share DATABASE_URL.
import { workerLoop } from "./worker.ts";

const raw = Number(process.env.WORKERS ?? 8);
const WORKERS = Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 8;
const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) throw new Error("DATABASE_URL wajib diisi");
const stop = { stopped: false };

for (let i = 0; i < WORKERS; i++) workerLoop(i, stop).catch(console.error);
console.log(`[worker] ${WORKERS} workers started`);

function shutdown(sig: string) {
  console.log(`[worker] ${sig} -> stop`);
  stop.stopped = true;
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
