// Entrypoint: starts API + workers + proxy maintenance.
//   bun run src/main.mts            (8 workers default, WORKERS env override)
//   bun run src/main.mts --serve    (api only)
//   bun run src/main.mts --seed "query" [...]
//   bun run src/main.mts --pure-nlp (atau NO_LLM=1 NO_DECISION=1)
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { NO_DECISION, NO_LLM, PURE_NLP } from "./flags.ts";
import { stats, insertSeedQueries, takeUnusedSeedQueries, markSeedQueriesUsed, claimByUrl, query, one, run, listIgnoreRules, addIgnoreRule, deleteIgnoreRule, retryWafBlocked, retryCleanByRegex, type IgnoreTarget } from "./db.ts";
import { seedFromEnv, harvestPool, checkProxies } from "./proxy.ts";
import { search, searchStream, keywordQueries, hasHealthySearchEngine } from "./search-adapter.ts";
import { workerLoop, processOne } from "./worker.ts";

const args = process.argv.slice(2);
const WORKERS = parseInt(process.env.WORKERS ?? "8", 10);
const seedIdx = args.indexOf("--seed");
const seeds = seedIdx >= 0 ? args.slice(seedIdx + 1).filter((a) => !a.startsWith("--")) : null;
const serveOnly = args.includes("--serve");

// --- seeding ---
await seedFromEnv();
if (seeds?.length) {
  for (const q of seeds) {
    const hits = await search(q, { limit: 15 });
    console.log(`[seed] "${q}": ${hits.length} hits`);
  }
  console.log("[seed] done. workers will pick up pending urls");
}

// --- background proxy maintenance (every 10 min) ---
async function maintainLoop() {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await Promise.all([
      harvestPool().catch(() => {}),
      checkProxies(20).catch(() => {}),
    ]);
    await Bun.sleep(600_000);
  }
}
// --- LLM-discovered search queries -> new seeds (every 90s) ---
async function seedQueryLoop() {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const qs = await takeUnusedSeedQueries(10);
    if (!qs.length) { await Bun.sleep(15_000); continue; } // jangan busy-spin
    for (const q of qs) {
      let ok = false;
      try {
        let total = 0, added = 0;
        for await (const h of searchStream(q, { limit: 15 })) {
          total++;
          if (h.isNew) {
            added++;
            fetchNow(h.url).catch((e) => console.error(`[seedq] fetch ${h.url}: ${e}`)); // URL baru -> langsung fetch, jangan nunggu antrean
          }
        }
        ok = total > 0 || await hasHealthySearchEngine();
        if (ok) {
          console.log(`[seedq] "${q}": ${total} hits, +${added} new`);
        } else {
          console.warn(`[seedq] "${q}": search engine mati/cooldown, tidak ditandai used`);
        }
      } catch (e) {
        console.error(`[seedq] "${q}" failed: ${e}`);
      }
      if (ok) {
        await markSeedQueriesUsed([q]);
      } else {
        await Bun.sleep(15_000);
        break;
      }
    }
  }
}

// --- fetch langsung URL baru dari search: klaim barisnya, proses inline ---
let fetchingNow = 0;
const FETCH_NOW_MAX = Number(process.env.FETCH_NOW_MAX ?? 4); // batas paralel inline
async function fetchNow(url: string) {
  if (serveOnly) return; // API-only: biarkan worker terpisah mengambil antrean
  if (fetchingNow >= FETCH_NOW_MAX) return; // sisanya jalan lewat worker biasa
  fetchingNow++;
  const row = await claimByUrl(url);
  if (!row) { fetchingNow--; return; } // sudah diklaim/diproses worker lain
  processOne(row)
    .then((note) => console.log(`[fetch-now] ${url.slice(0, 70)} -> ${note}`))
    .catch((e) => console.error(`[fetch-now] ${url.slice(0, 70)} error: ${e}`))
    .finally(() => { fetchingNow--; });
}


// --- keyword watcher: keyword baru -> langsung search (kombinasi acak) ---
let lastKwId = (await one<{ m: number | null }>(`SELECT MAX(id) m FROM keywords`))?.m ?? 0;
async function keywordWatcher() {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await Bun.sleep(5_000);
    try {
      const rows = await query<{ id: number; term: string }>(
        `SELECT id, term FROM keywords WHERE id > $1 ORDER BY id LIMIT 50`,
        [lastKwId],
      );
      if (!rows.length) continue;
      lastKwId = rows[rows.length - 1].id;
      const qs = keywordQueries(rows.map((r) => r.term)).slice(0, 8);
      await insertSeedQueries(qs, `watcher`);
      for (const q of qs) {
        let ok = false;
        try {
          let total = 0, added = 0;
          for await (const h of searchStream(q, { limit: 12 })) {
            total++;
            if (h.isNew) {
              added++;
              fetchNow(h.url).catch((e) => console.error(`[kw-watch] fetch ${h.url}: ${e}`)); // URL baru -> langsung fetch, jangan nunggu antrean
            }
          }
          ok = total > 0 || await hasHealthySearchEngine();
          if (ok) {
            console.log(`[kw-watch] "${q}": ${total} hits, +${added} new`);
          } else {
            console.warn(`[kw-watch] "${q}": search engine mati/cooldown, tidak ditandai used`);
          }
        } catch (e) {
          console.error(`[kw-watch] "${q}" failed: ${e}`);
        }
        if (ok) await markSeedQueriesUsed([q]); // watcher sudah mencari, jangan diulang seedq
      }
    } catch (e) {
      console.error(`[kw-watch] error: ${e}`);
    }
  }
}
keywordWatcher();
seedQueryLoop();

 // --- background proxy maintenance (every 10 min) ---
maintainLoop();

// --- workers ---
const stop = { stopped: false };
const n = seeds || serveOnly ? 0 : WORKERS; // --seed / --serve: no workers here
for (let i = 0; i < n; i++) workerLoop(i, stop).catch(console.error);
console.log(`[harness] ${n} workers started`);

// --- API ---
const API_HOST = process.env.API_HOST ?? "127.0.0.1";
const API_PORT = Number(process.env.API_PORT ?? 8787);
const TOKEN_FILE = process.env.API_TOKEN_FILE ?? ".api-token";
function loadApiToken(): string {
  const fromEnv = process.env.API_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const saved = readFileSync(TOKEN_FILE, "utf8").trim();
    if (saved) {
      try { chmodSync(TOKEN_FILE, 0o600); } catch { /* read-only fs */ }
      return saved;
    }
  } catch { /* file belum ada */ }
  const token = randomBytes(24).toString("hex");
  writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
  console.log(`[auth] token API dibuat: ${TOKEN_FILE}`);
  return token;
}
const API_TOKEN = loadApiToken();
function authorized(req: Request): boolean {
  const header = req.headers.get("authorization") ?? "";
  let got = "";
  if (header.startsWith("Bearer ")) got = header.slice(7).trim();
  else if (header.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    got = i >= 0 ? decoded.slice(i + 1) : decoded;
  }
  if (!got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(API_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}
function urlFilter(u: URL): { where: string; params: string[]; filtered: boolean } | null {
  const conds: string[] = [];
  const params: string[] = [];
  let filtered = false;

  const judol = u.searchParams.get("judol");
  if (judol !== null) {
    const v = judol.toLowerCase();
    if (v === "1" || v === "true") { conds.push("label='judol'"); filtered = true; }
    else if (v === "0" || v === "false") { conds.push("label<>'judol'"); filtered = true; }
    else return null;
  } else {
    const label = u.searchParams.get("label")?.trim();
    if (label) {
      params.push(label);
      conds.push(`label=$${params.length}`);
      filtered = true;
    }
  }

  const q = u.searchParams.get("q")?.trim();
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`);
    const p = `$${params.length}`;
    conds.push(`(url ILIKE ${p} OR title ILIKE ${p})`);
    filtered = true;
  }

  return {
    where: conds.length ? conds.join(" AND ") : "1=1",
    params,
    filtered,
  };
}
function intParam(u: URL, name: string, def: number, max: number): number {
  const n = Number(u.searchParams.get(name));
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def;
}
const CSV_COLS = ["url", "title", "label", "score", "host", "depth", "fetched_at"] as const;
function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // cegah formula injection di Excel
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(rows: Record<string, unknown>[]): string {
  return [
    CSV_COLS.join(","),
    ...rows.map((r) => CSV_COLS.map((c) => csvCell(r[c])).join(",")),
  ].join("\n") + "\n";
}
let statsCache: { data: Record<string, number>; at: number } | null = null;
let statsPending: Promise<Record<string, number>> | null = null;
async function cachedStats(): Promise<Record<string, number>> {
  if (statsCache && Date.now() - statsCache.at < 10_000) return statsCache.data;
  if (!statsPending) {
    statsPending = (async () => {
      try {
        const out: Record<string, number> = { urls: 0, pending: 0, proxies: 0, keywords: 0 };
        for (const r of await query<{ label: string; n: number; p: number }>(
          `SELECT label, COUNT(*)::int n, COUNT(*) FILTER (WHERE status='pending')::int p FROM urls GROUP BY label`,
        )) {
          out[r.label] = r.n;
          out.urls += r.n;
          out.pending += r.p;
        }
        out.proxies = (await one<{ n: number }>(`SELECT COUNT(*)::int n FROM proxies WHERE alive=1`))!.n;
        out.keywords = (await one<{ n: number }>(`SELECT COUNT(*)::int n FROM keywords`))!.n;
        statsCache = { data: out, at: Date.now() };
        return out;
      } finally {
        statsPending = null;
      }
    })();
  }
  return statsPending;
}

Bun.serve({
  hostname: API_HOST,
  port: API_PORT,
  idleTimeout: 90, // moli/DDG via proxy bisa >10s
  async fetch(req) {
    const u = new URL(req.url);
    const path = u.pathname;
    if (path === "/healthz") {
      return Response.json({ workers: n, uptime: process.uptime() | 0 });
    }
    if (!authorized(req)) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="judol"' },
      });
    }
    if (path === "/")
      return new Response(Bun.file(new URL("./dashboard.html", import.meta.url)));
    if (path === "/stats") {
      return Response.json(await cachedStats());
    }
    if (path === "/search") {
      const q = u.searchParams.get("q");
      if (!q) return new Response("missing q", { status: 400 });
      const engine = u.searchParams.get("engine");
      return Response.json(await search(q, { limit: Number(u.searchParams.get("limit") ?? 10), engine: engine ?? undefined }));
    }
    if (path === "/urls") {
      const f = urlFilter(u);
      if (!f) return new Response("bad judol (use 1/0)", { status: 400 });
      const limit = intParam(u, "limit", 200, 1000);
      const cols = f.filtered ? "url,title,label,score,evidence,depth,fetched_at" : "url,title,label,score,depth";
      const order = f.filtered ? "score DESC, id DESC" : "id DESC";
      return Response.json(await query(
        `SELECT ${cols} FROM urls WHERE ${f.where} ORDER BY ${order} LIMIT ${limit}`,
        f.params,
      ));
    }
    if (path === "/urls/retry-waf" && req.method === "POST") {
      const retried = await retryWafBlocked();
      return Response.json({ ok: true, retried });
    }
    if (path === "/urls/retry-clean" && req.method === "POST") {
      const { pattern } = await req.json().catch(() => ({ pattern: null }));
      const p = String(pattern ?? "").trim();
      if (!p) return new Response("missing pattern", { status: 400 });
      try { new RegExp(p, "i"); } catch { return new Response("invalid regex", { status: 400 }); }
      try {
        const retried = await retryCleanByRegex(p);
        return Response.json({ ok: true, retried, pattern: p });
      } catch (e) {
        return new Response(`invalid postgres regex: ${e}`, { status: 400 });
      }
    }
    if (path === "/export.csv") {
      const f = urlFilter(u);
      if (!f) return new Response("bad judol (use 1/0)", { status: 400 });
      const limit = intParam(u, "limit", 50_000, 500_000);
      const rows = await query(
        `SELECT url,title,label,score,host,depth,fetched_at FROM urls WHERE ${f.where} ORDER BY id DESC LIMIT ${limit}`,
        f.params,
      ) as Record<string, unknown>[];
      return new Response("\uFEFF" + toCsv(rows), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="urls.csv"',
        },
      });
    }
    if (path === "/keywords") {
      if (req.method === "POST") {
        const { term, weight } = await req.json().catch(() => ({ term: null }));
        const t = String(term ?? "").trim().toLowerCase();
        if (!t || t.length < 3) return new Response("bad term", { status: 400 });
        await run(`INSERT INTO keywords (term, weight, origin, created_at) VALUES ($1, $2, 'manual', unixepoch()) ON CONFLICT DO NOTHING`, [t, Number(weight) || 3]);
        return Response.json({ ok: true, term: t });
      }
      if (req.method === "DELETE") {
        const { term } = await req.json().catch(() => ({ term: null }));
        await run(`DELETE FROM keywords WHERE term = $1 AND origin != 'seed'`, [String(term ?? "").trim().toLowerCase()]);
        return Response.json({ ok: true });
      }
      const limit = intParam(u, "limit", 1000, 50_000);
      return Response.json(await query(
        `SELECT term, weight, origin, learned_from FROM keywords ORDER BY origin, weight DESC LIMIT ${limit}`,
      ));
    }
    if (path === "/hosts") {
      return Response.json(await query(
        `SELECT h.host, h.verdict, h.status, h.miss_count, h.internal_queued,
                h.first_seen_via,
                (SELECT COUNT(*) FROM urls u WHERE u.host=h.host AND u.label='judol') judol_pages,
                (SELECT COUNT(*) FROM urls u WHERE u.host=h.host AND u.status='pending') pending
         FROM hosts h
         ORDER BY CASE h.verdict WHEN 'judol' THEN 0 WHEN 'unknown' THEN 1 ELSE 2 END,
                  h.miss_count ASC
         LIMIT 300`,
      ));
    }
    if (path === "/edges") {
      return Response.json(await query(
        `SELECT e.from_host, e.to_host, e.type, e.via_url,
                hf.verdict AS from_verdict, ht.verdict AS to_verdict
         FROM edges e
         LEFT JOIN hosts hf ON hf.host=e.from_host
         LEFT JOIN hosts ht ON ht.host=e.to_host
         ORDER BY e.id DESC LIMIT 300`,
      ));
    }
    if (path === "/seed_queries") {
      return Response.json(await query(`SELECT query, used, origin_url, created_at FROM seed_queries ORDER BY id DESC LIMIT 100`));
    }
    if (path === "/proxies") {
      return Response.json(await query(`SELECT url, origin, alive, latency_ms, fail_count FROM proxies ORDER BY alive DESC, latency_ms LIMIT 500`));
    }
    if (path === "/ignore_rules") {
      if (req.method === "POST") {
        const { pattern, target, note } = await req.json().catch(() => ({ pattern: null }));
        const p = String(pattern ?? "").trim();
        if (!p) return new Response("missing pattern", { status: 400 });
        try { new RegExp(p, "i"); } catch { return new Response("invalid regex", { status: 400 }); }
        const t: IgnoreTarget = target === "domain" || target === "url" ? target : "both";
        await addIgnoreRule(p, t, String(note ?? "").trim());
        return Response.json({ ok: true, pattern: p, target: t });
      }
      if (req.method === "DELETE") {
        const { id } = await req.json().catch(() => ({ id: null }));
        const n = Number(id);
        if (!Number.isInteger(n) || n <= 0) return new Response("bad id", { status: 400 });
        await deleteIgnoreRule(n);
        return Response.json({ ok: true });
      }
      return Response.json(await listIgnoreRules());
    }
    if (path === "/seed" && req.method === "POST") {
      const { query, limit } = await req.json().catch(() => ({ query: null }));
      if (!query) return new Response("missing query", { status: 400 });
      const hits = await search(query, { limit: limit ?? 15 });
      return Response.json({ inserted: true, hits: hits.length });
    }
    return new Response("not found", { status: 404 });
  },
});
const mode = PURE_NLP ? "pure-nlp" : NO_LLM || NO_DECISION ? "no-model" : "ai";
console.log(`[harness] api on ${API_HOST}:${API_PORT} mode=${mode} (/stats /search /urls /export.csv /hosts /edges /keywords /proxies /seed)`);
process.on("SIGINT", () => { stop.stopped = true; process.exit(0); });
