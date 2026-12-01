// Postgres schema + helpers (Bun.SQL). DATABASE_URL env; skema dibuat otomatis.
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("DATABASE_URL wajib diisi");

export const sql = new Bun.SQL(DATABASE_URL);

type Row = Record<string, unknown>;

/** Jalankan SELECT, kembalikan semua baris. */
export async function query<T = Row>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await sql.unsafe(text, params)) as T[];
}

/** SELECT 1 baris atau null. */
export async function one<T = Row>(text: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

/** INSERT/UPDATE/DELETE; return jumlah baris terdampak. */
export async function run(text: string, params: unknown[] = []): Promise<number> {
  const res = (await sql.unsafe(text, params)) as unknown as { affectedRows?: number; length?: number };
  return res.affectedRows ?? res.length ?? 0;
}

// --- koneksi bisa belum siap (docker compose) -> retry sebelum skema ---
for (let i = 0; ; i++) {
  try {
    await sql`SELECT 1`;
    break;
  } catch (e) {
    if (i >= 30) throw e;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// Fast-path: lewati DDL + migrasi timestamp jika skema terbaru sudah ada.
const [schemaReady] = (await sql.unsafe(
  `SELECT (to_regclass('public.ignore_rules') IS NOT NULL
       AND to_regclass('public.idx_urls_title_trgm') IS NOT NULL
       AND to_regclass('public.idx_urls_label_score') IS NOT NULL) AS ok`,
)) as unknown as { ok: boolean }[];

// Serialize schema bootstrap across concurrent worker/API containers to avoid
// Postgres catalog race (`XX000: tuple concurrently updated` in simple_heap_update).
if (!schemaReady?.ok) await sql.begin(async (tx) => {
  await tx.unsafe(`SELECT pg_advisory_xact_lock(7482910)`);

  await tx.unsafe(`
CREATE OR REPLACE FUNCTION unixepoch() RETURNS double precision AS
$$ SELECT EXTRACT(EPOCH FROM now())::double precision $$ LANGUAGE sql;
`);

  await tx.unsafe(`
CREATE TABLE IF NOT EXISTS urls (
  id SERIAL PRIMARY KEY,
  url TEXT,
  norm_url TEXT,
  discovered_from TEXT,
  source TEXT DEFAULT 'crawl',        -- 'crawl' | 'search'
  status TEXT DEFAULT 'pending',      -- 'pending' | 'in_progress' | 'done' | 'skipped'
  label TEXT DEFAULT 'unclassified',  -- 'judol'|'clean'|'waf_blocked'|'error'|'unclassified'|'duplicate'
  score REAL DEFAULT 0,
  evidence TEXT,                      -- JSON: keyword hits, http code, snippet
  title TEXT,
  content_len INTEGER,
  depth INTEGER DEFAULT 0,
  fetched_at DOUBLE PRECISION,
  created_at DOUBLE PRECISION,
  host TEXT,
  priority INTEGER DEFAULT 50,
  content_hash TEXT,
  claimed_at DOUBLE PRECISION,
  kind TEXT DEFAULT 'internal',
  skip_reason TEXT,
  attempts INTEGER DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_urls_url_md5 ON urls ((md5(url)));
CREATE UNIQUE INDEX IF NOT EXISTS idx_urls_norm_md5 ON urls ((md5(norm_url)));
CREATE INDEX IF NOT EXISTS idx_urls_status ON urls(status);
CREATE INDEX IF NOT EXISTS idx_urls_label ON urls(label);
CREATE INDEX IF NOT EXISTS idx_urls_host_label ON urls(host, label);
CREATE INDEX IF NOT EXISTS idx_urls_host_status ON urls(host, status);
CREATE INDEX IF NOT EXISTS idx_urls_content_hash ON urls(content_hash);
CREATE INDEX IF NOT EXISTS idx_urls_label_score ON urls(label, score DESC, id DESC);
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_urls_url_trgm ON urls USING gin (url gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_urls_title_trgm ON urls USING gin (title gin_trgm_ops);

CREATE TABLE IF NOT EXISTS proxies (
  id SERIAL PRIMARY KEY,
  url TEXT,
  latency_ms INTEGER,
  fail_count INTEGER DEFAULT 0,
  alive INTEGER DEFAULT 1,
  origin TEXT,                        -- 'env' | 'pool'
  last_checked DOUBLE PRECISION
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_proxies_url_md5 ON proxies ((md5(url)));

CREATE TABLE IF NOT EXISTS keywords (
  id SERIAL PRIMARY KEY,
  term TEXT,
  weight REAL DEFAULT 1,
  origin TEXT,                        -- 'seed' | 'learned' | 'manual'
  learned_from TEXT,
  created_at DOUBLE PRECISION
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_keywords_term_md5 ON keywords ((md5(term)));

CREATE TABLE IF NOT EXISTS seed_queries (
  id SERIAL PRIMARY KEY,
  query TEXT,
  origin_url TEXT,
  used INTEGER DEFAULT 0,             -- 0 = belum dicari, 1 = sudah
  created_at DOUBLE PRECISION
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seed_queries_query_md5 ON seed_queries ((md5(query)));

CREATE TABLE IF NOT EXISTS engine_health (
  engine TEXT PRIMARY KEY,
  until_ms DOUBLE PRECISION NOT NULL,
  reason TEXT
);

CREATE TABLE IF NOT EXISTS hosts (
  host            TEXT PRIMARY KEY,
  verdict         TEXT NOT NULL DEFAULT 'unknown',  -- unknown | judol | clean
  status          TEXT NOT NULL DEFAULT 'active',   -- active | stopped | dead_end
  miss_count      INTEGER NOT NULL DEFAULT 0,
  internal_queued INTEGER NOT NULL DEFAULT 0,        -- batas N internal per host (R12)
  first_seen_via  TEXT,
  first_seen_at   DOUBLE PRECISION NOT NULL,
  verdict_at      DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS edges (
  id        SERIAL PRIMARY KEY,
  from_host TEXT NOT NULL,
  to_host   TEXT NOT NULL,
  type      TEXT NOT NULL,                          -- link | redirect
  via_url   TEXT,
  UNIQUE (from_host, to_host, type)
);
CREATE TABLE IF NOT EXISTS evidence_links (
  id            SERIAL PRIMARY KEY,
  url           TEXT NOT NULL,
  type          TEXT NOT NULL,                      -- telegram | whatsapp | linktree | social | other
  found_on_host TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_url_host ON evidence_links ((md5(url)), found_on_host);
CREATE TABLE IF NOT EXISTS ignore_rules (
  id         SERIAL PRIMARY KEY,
  pattern    TEXT NOT NULL,
  target     TEXT NOT NULL DEFAULT 'both',          -- domain | url | both
  note       TEXT,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at DOUBLE PRECISION
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ignore_rules_unique ON ignore_rules ((md5(pattern)), target);
`);
  await tx.unsafe(`
  UPDATE urls SET fetched_at=FLOOR(fetched_at/1000) WHERE fetched_at > 100000000000;
  UPDATE urls SET created_at=FLOOR(created_at/1000) WHERE created_at > 100000000000;
  UPDATE urls SET claimed_at=FLOOR(claimed_at/1000) WHERE claimed_at > 100000000000;
  UPDATE hosts SET first_seen_at=FLOOR(first_seen_at/1000) WHERE first_seen_at > 100000000000;
  UPDATE hosts SET verdict_at=FLOOR(verdict_at/1000) WHERE verdict_at > 100000000000;
  UPDATE keywords SET created_at=FLOOR(created_at/1000) WHERE created_at > 100000000000;
  UPDATE seed_queries SET created_at=FLOOR(created_at/1000) WHERE created_at > 100000000000;
  UPDATE proxies SET last_checked=FLOOR(last_checked/1000) WHERE last_checked > 100000000000;
`);
});

// --- circuit breaker per engine/fetcher: 1 failure -> skip pemanggil (lintas proses) ---
function cooldownMs(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1000 ? n : fallback;
}
const COOLDOWN_MS = cooldownMs("ENGINE_COOLDOWN_MS", 300_000);
const QUOTA_COOLDOWN_MS = cooldownMs("ENGINE_QUOTA_COOLDOWN_MS", 1_800_000);
const QUOTA_RE = /free ?usage|quota|limit|unauthor|invalid.*key|payment|billing/i;

export async function engineBlocked(engine: string): Promise<boolean> {
  const row = await one<{ until_ms: number }, [string]>(
    `SELECT until_ms FROM engine_health WHERE engine=$1`, [engine],
  );
  if (!row) return false;
  if (row.until_ms > Date.now()) return true;
  await run(`DELETE FROM engine_health WHERE engine=$1`, [engine]);
  return false;
}

export async function markEngineDown(engine: string, reason: string, status = 0) {
  const now = Date.now();
  const row = await one<{ until_ms: number }, [string]>(
    `SELECT until_ms FROM engine_health WHERE engine=$1`, [engine],
  );
  if (row && row.until_ms > now) return; // sudah ditandai proses lain
  const quota = status === 401 || status === 402 || status === 403 || status === 429 ||
    QUOTA_RE.test(reason);
  const ttl = quota ? QUOTA_COOLDOWN_MS : COOLDOWN_MS;
  await run(
    `INSERT INTO engine_health (engine, until_ms, reason) VALUES ($1, $2, $3)
     ON CONFLICT(engine) DO UPDATE SET until_ms=EXCLUDED.until_ms, reason=EXCLUDED.reason`,
    [engine, now + ttl, reason.slice(0, 200)],
  );
  console.error(`[engine] ${engine} down ${Math.round(ttl / 1000)}s: ${reason.slice(0, 120)}`);
}

export async function insertSeedQueries(queries: string[], originUrl: string) {
  for (const q of queries) {
    const term = q.trim();
    if (!term || term.length < 4 || term.length > 120) continue;
    await run(
      `INSERT INTO seed_queries (query, origin_url, created_at) VALUES ($1, $2, unixepoch())
       ON CONFLICT DO NOTHING`,
      [term, originUrl],
    );
  }
}

export async function takeUnusedSeedQueries(limit: number): Promise<string[]> {
  const rows = await query<{ query: string }, [number]>(
    `SELECT query FROM seed_queries WHERE used=0 ORDER BY RANDOM() LIMIT $1`, [limit],
  );
  return rows.map((r) => r.query);
}

export async function markSeedQueriesUsed(queries: string[]) {
  if (!queries.length) return;
  await run(`UPDATE seed_queries SET used=1 WHERE query = ANY($1)`, [queries]);
}

export interface UrlRow {
  id: number;
  url: string;
  norm_url: string | null;
  host: string | null;
  discovered_from: string | null;
  source: string;
  kind: string;
  priority: number;
  status: string;
  skip_reason: string | null;
  attempts: number;
  label: string;
  score: number;
  evidence: string | null;
  title: string | null;
  content_len: number | null;
  content_hash: string | null;
  depth: number;
  fetched_at: number | null;
  created_at: number;
}

// --- helper murni: normalisasi URL/host, deteksi aset statis ---
const TRACKING_RE = /^(utm_|fbclid$|gclid$)/;

export function normUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  for (const [k] of [...u.searchParams]) if (TRACKING_RE.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  if (u.pathname !== "/" && u.pathname.endsWith("/")) u.pathname = u.pathname.replace(/\/+$/, "");
  if (u.port === "80" || u.port === "443") u.port = "";
  return u.href;
}

export function normHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch { return ""; }
}

const STATIC_EXT_RE =
  /\.(?:css|js|mjs|cjs|map|json|xml|rss|atom|csv|ico|jpe?g|png|gif|webp|svg|avif|bmp|tiff?|woff2?|ttf|otf|eot|mp4|webm|mkv|mov|avi|mp3|wav|ogg|m4a|zip|rar|7z|tar|gz|bz2|xz|pdf|docx?|xlsx?|pptx?|apk|xapk|exe|dmg|iso|bin)$/i;

/** Hanya ekstensi akhir; tidak memakai pola path. */
export function isStaticAssetUrl(raw: string): boolean {
  try {
    return STATIC_EXT_RE.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

export type IgnoreTarget = "domain" | "url" | "both";
export interface IgnoreRuleRow {
  id: number;
  pattern: string;
  target: IgnoreTarget;
  note: string | null;
  enabled: number;
  created_at: number | null;
}

const IGNORE_CACHE_TTL_MS = 30_000;
let ignoreCache: { rules: { re: RegExp; target: IgnoreTarget }[]; at: number } | null = null;

async function getCompiledIgnoreRules() {
  if (ignoreCache && Date.now() - ignoreCache.at < IGNORE_CACHE_TTL_MS) return ignoreCache.rules;
  const rows = await query<{ pattern: string; target: string }>(
    `SELECT pattern, target FROM ignore_rules WHERE enabled=1 ORDER BY id ASC`,
  );
  const compiled: { re: RegExp; target: IgnoreTarget }[] = [];
  for (const r of rows) {
    try {
      const target: IgnoreTarget = r.target === "domain" || r.target === "url" ? r.target : "both";
      compiled.push({ re: new RegExp(r.pattern, "i"), target });
    } catch { /* skip invalid regex */ }
  }
  ignoreCache = { rules: compiled, at: Date.now() };
  return compiled;
}

/** Cek apakah URL atau domain cocok dengan salah satu regex ignore aktif. */
export async function isIgnoredUrl(rawUrl: string, host?: string): Promise<boolean> {
  const rules = await getCompiledIgnoreRules();
  if (!rules.length) return false;
  const h = host ?? normHost(rawUrl);
  for (const { re, target } of rules) {
    if (target === "domain" && re.test(h)) return true;
    if (target === "url" && re.test(rawUrl)) return true;
    if (target === "both" && (re.test(h) || re.test(rawUrl))) return true;
  }
  return false;
}

export async function listIgnoreRules(): Promise<IgnoreRuleRow[]> {
  return query<IgnoreRuleRow>(`SELECT id, pattern, target, note, enabled, created_at FROM ignore_rules ORDER BY id DESC`);
}

export async function addIgnoreRule(pattern: string, target: IgnoreTarget = "both", note = ""): Promise<void> {
  await run(
    `INSERT INTO ignore_rules (pattern, target, note, enabled, created_at) VALUES ($1, $2, $3, 1, unixepoch())
     ON CONFLICT DO NOTHING`,
    [pattern, target, note || null],
  );
  ignoreCache = null;
}

export async function deleteIgnoreRule(id: number): Promise<void> {
  await run(`DELETE FROM ignore_rules WHERE id=$1`, [id]);
  ignoreCache = null;
}

/** Masukkan ulang semua URL berlabel waf_blocked ke antrean pending dan aktifkan kembali host dead_end. */
export async function retryWafBlocked(): Promise<number> {
  return sql.begin(async (tx) => {
    await tx.unsafe(
      `UPDATE hosts SET status='active'
       WHERE status='dead_end'
         AND host IN (SELECT DISTINCT host FROM urls WHERE label='waf_blocked' AND host IS NOT NULL)`,
    );
    const res = (await tx.unsafe(
      `UPDATE urls
       SET status='pending', label='unclassified', attempts=0, claimed_at=NULL
       WHERE label='waf_blocked'`,
    )) as unknown as { affectedRows?: number; length?: number };
    return res.affectedRows ?? res.length ?? 0;
  });
}

/** Masukkan ulang URL berlabel clean yang cocok regex (url/title) ke antrean pending. */
export async function retryCleanByRegex(pattern: string): Promise<number> {
  return sql.begin(async (tx) => {
    await tx.unsafe(
      `UPDATE hosts SET status='active', verdict='unknown', miss_count=0
       WHERE (status IN ('stopped', 'dead_end') OR verdict='clean')
         AND host IN (SELECT DISTINCT host FROM urls WHERE label='clean' AND (url ~* $1 OR title ~* $1) AND host IS NOT NULL)`,
      [pattern],
    );
    const res = (await tx.unsafe(
      `UPDATE urls
       SET status='pending', label='unclassified', attempts=0, claimed_at=NULL
       WHERE label='clean' AND (url ~* $1 OR title ~* $1)`,
      [pattern],
    )) as unknown as { affectedRows?: number; length?: number };
    return res.affectedRows ?? res.length ?? 0;
  });
}

/** Enqueue idempoten (R17): dedup lewat norm_url unik, lewati host dead_end/stopped & ignore_rules. Return true jika benar-benar baru. */
export async function enqueue(
  url: string, discoveredFrom: string, kind: "seed" | "internal" | "external" | "redirect",
  priority: number, depth: number,
): Promise<boolean> {
  const n = normUrl(url);
  if (!n || isStaticAssetUrl(n)) return false;
  const host = normHost(n);
  if (await isIgnoredUrl(n, host)) return false;
  return (await run(
    `INSERT INTO urls (url, norm_url, host, discovered_from, source, kind, priority, depth, status, created_at)
     SELECT $1, $2, $3, $4, 'crawl', $5, $6, $7, 'pending', unixepoch()
     WHERE NOT EXISTS (SELECT 1 FROM hosts WHERE host = $3 AND status IN ('dead_end', 'stopped'))
     ON CONFLICT DO NOTHING`,
    [url, n, host, discoveredFrom, kind, priority, depth],
  )) > 0;
}

const HOST_LOCK_KEY = (host: string) =>
  `SELECT pg_advisory_xact_lock(hashtextextended($1, 0) & 4611686018427387903)`;

/** Klaim atomik 1 job: satu URL per host pada satu waktu (rate limit host),
 *  skip host stopped/dead_end (PRD 7 + focus shift), SKIP LOCKED antar proses. */
const CLAIM_SQL = `
SELECT u.* FROM urls u
WHERE u.status='pending' AND u.label <> 'duplicate'
  AND COALESCE((SELECT h.status FROM hosts h WHERE h.host=u.host),'active') NOT IN ('stopped','dead_end')
  AND NOT EXISTS (SELECT 1 FROM urls b WHERE b.status='in_progress' AND b.host=u.host)
ORDER BY u.priority, u.id
LIMIT 1
FOR UPDATE OF u SKIP LOCKED`;

export async function claimOne(): Promise<UrlRow | null> {
  return (await sql.begin(async (tx) => {
    for (let i = 0; i < 8; i++) {
      const rows = (await tx.unsafe(CLAIM_SQL)) as unknown as UrlRow[];
      if (!rows.length) return null;
      const row = rows[0];
      if (!row.host) {
        const claimed = (await tx.unsafe(
          `UPDATE urls SET status='in_progress', claimed_at=unixepoch(), attempts=attempts+1
           WHERE id=$1 RETURNING *`, [row.id],
        )) as unknown as UrlRow[];
        return claimed[0] ?? null;
      }
      // Kunci host agar dua proses tidak menilai dua URL host yang sama bersamaan.
      await tx.unsafe(HOST_LOCK_KEY(row.host), [row.host]);
      const busy = (await tx.unsafe(
        `SELECT count(*)::int AS n FROM urls WHERE host=$1 AND status='in_progress' AND id<>$2`,
        [row.host, row.id],
      ))[0] as { n: number };
      if (busy.n === 0) {
        const claimed = (await tx.unsafe(
          `UPDATE urls SET status='in_progress', claimed_at=unixepoch(), attempts=attempts+1
           WHERE id=$1 RETURNING *`, [row.id],
        )) as unknown as UrlRow[];
        return claimed[0] ?? null;
      }
      await tx.unsafe(
        `UPDATE urls SET status='pending', claimed_at=NULL WHERE id=$1`, [row.id],
      );
    }
    return null;
  })) as unknown as UrlRow | null;
}

/** Lease recovery: in_progress > 300s kembali pending. */
export async function releaseOne(id: number) {
  await run(`UPDATE urls SET status='pending', claimed_at=NULL WHERE id=$1`, [id]);
}

export async function recoverLease() {
  await run(`UPDATE urls SET status='pending', claimed_at=NULL
          WHERE status='in_progress' AND claimed_at < unixepoch() - 300`);
}

/** Klaim URL spesifik (fetch langsung dari watcher): pending -> in_progress, hormati lock host. */
export async function claimByUrl(url: string): Promise<UrlRow | null> {
  const n = normUrl(url);
  if (!n || isStaticAssetUrl(n)) return null;
  return (await sql.begin(async (tx) => {
    const rows = (await tx.unsafe(
      `UPDATE urls SET status='in_progress', claimed_at=unixepoch(), attempts=attempts+1
       WHERE md5(norm_url)=md5($1) AND status='pending' AND label <> 'duplicate'
       RETURNING *`, [n],
    )) as unknown as UrlRow[];
    if (!rows.length) return null;
    const row = rows[0];
    if (row.host) {
      await tx.unsafe(HOST_LOCK_KEY(row.host), [row.host]);
      const busy = (await tx.unsafe(
        `SELECT count(*)::int AS n FROM urls WHERE host=$1 AND status='in_progress' AND id<>$2`,
        [row.host, row.id],
      ))[0] as { n: number };
      if (busy.n > 0) {
        await tx.unsafe(
          `UPDATE urls SET status='pending', claimed_at=NULL WHERE id=$1`, [row.id],
        );
        return null;
      }
    }
    return row;
  })) as unknown as UrlRow | null;
}

export async function upsertHost(host: string, via: string) {
  if (!host) return;
  await run(
    `INSERT INTO hosts (host, first_seen_via, first_seen_at) VALUES ($1, $2, unixepoch())
     ON CONFLICT (host) DO NOTHING`,
    [host, via],
  );
}

export async function hostVerdict(host: string): Promise<string> {
  const r = await one<{ verdict: string; status: string }, [string]>(
    `SELECT verdict, status FROM hosts WHERE host=$1`, [host],
  );
  if (!r) return "unknown";
  if (r.status === "stopped" || r.status === "dead_end") return r.status;
  return r.verdict;
}

export async function setHostVerdict(host: string, verdict: "judol" | "clean") {
  await run(
    `INSERT INTO hosts (host, verdict, verdict_at, first_seen_at) VALUES ($1, $2, unixepoch(), unixepoch())
     ON CONFLICT(host) DO UPDATE SET verdict=EXCLUDED.verdict, verdict_at=EXCLUDED.verdict_at`,
    [host, verdict],
  );
}

/** R5/R6: +1 miss atau reset (focus shift). Return miss baru. */
export async function bumpMiss(host: string, reset = false): Promise<number> {
  await upsertHost(host, "miss");
  await run(`UPDATE hosts SET miss_count=CASE WHEN $1 THEN 0 ELSE miss_count+1 END WHERE host=$2`,
    [reset, host]);
  const r = await one<{ miss_count: number }, [string]>(
    `SELECT miss_count FROM hosts WHERE host=$1`, [host],
  );
  return r!.miss_count;
}

export async function stopHost(host: string, status: "stopped" | "dead_end") {
  await run(`UPDATE hosts SET status=$1 WHERE host=$2`, [status, host]);
}

export async function insertEdge(fromHost: string, toHost: string, type: string, viaUrl: string) {
  if (!fromHost || !toHost || fromHost === toHost) return;
  await run(`INSERT INTO edges (from_host, to_host, type, via_url) VALUES ($1, $2, $3, $4)
          ON CONFLICT DO NOTHING`, [fromHost, toHost, type, viaUrl]);
}

/** Focus shift: buang antrean pending milik host yang diberhentikan. */
export async function dropHostPending(host: string, reason: string) {
  await run(`UPDATE urls SET status='skipped', skip_reason=$1 WHERE host=$2 AND status='pending'`,
    [reason, host]);
}

/** Boost prioritas URL pending di host tetangga (edges keluar) saat host jadi judol. */
export async function boostNeighbors(host: string) {
  await run(
    `UPDATE urls SET priority=GREATEST(0, priority-20)
     WHERE status='pending' AND host IN (SELECT to_host FROM edges WHERE from_host=$1)`,
    [host],
  );
}

/** Kuota N internal per host (R12): naikkan counter, return jumlah terpakai. */
export async function useInternalSlot(host: string): Promise<number> {
  await upsertHost(host, "internal");
  await run(`UPDATE hosts SET internal_queued=internal_queued+1 WHERE host=$1`, [host]);
  const r = await one<{ internal_queued: number }, [string]>(
    `SELECT internal_queued FROM hosts WHERE host=$1`, [host],
  );
  return r!.internal_queued;
}

export async function internalQueued(host: string): Promise<number> {
  const r = await one<{ internal_queued: number }, [string]>(
    `SELECT internal_queued FROM hosts WHERE host=$1`, [host],
  );
  return r?.internal_queued ?? 0;
}

const EVIDENCE_RE: [RegExp, string][] = [
  [/t\.me|telegram/i, "telegram"],
  [/wa\.me|whatsapp/i, "whatsapp"],
  [/linktr\.ee/i, "linktree"],
  [/facebook|instagram|twitter|x\.com|youtube|tiktok/i, "social"],
];

export async function insertEvidenceLink(url: string, foundOnHost: string) {
  const type = EVIDENCE_RE.find(([re]) => re.test(url))?.[1];
  if (!type) return;
  await run(`INSERT INTO evidence_links (url, type, found_on_host) VALUES ($1, $2, $3)
          ON CONFLICT DO NOTHING`, [url, type, foundOnHost]);
}

export async function insertUrl(
  url: string,
  discoveredFrom: string,
  source: string,
  depth: number,
  pending = true,
): Promise<boolean> {
  if (isStaticAssetUrl(url)) return false;
  // dedup lewat norm_url; url asli tetap disimpan
  const n = normUrl(url) ?? url;
  const host = normHost(n);
  if (await isIgnoredUrl(n, host)) return false;
  return (await run(
    `INSERT INTO urls (url, norm_url, host, discovered_from, source, depth, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, unixepoch())
     ON CONFLICT DO NOTHING`,
    [url, n, host, discoveredFrom, source, depth, pending ? "pending" : "skipped"],
  )) > 0;
}

export async function updateUrl(id: number, patch: Record<string, unknown>) {
  const cols = Object.keys(patch);
  if (!cols.length) return;
  await run(
    `UPDATE urls SET ${cols.map((c, i) => `${c}=$${i + 1}`).join(", ")} WHERE id=$${cols.length + 1}`,
    [...Object.values(patch), id],
  );
}

export interface ProxyRow {
  id: number;
  url: string;
  latency_ms: number;
  fail_count: number;
  alive: number;
  origin: string;
}

export async function insertProxy(url: string, origin: string): Promise<boolean> {
  return (await run(
    `INSERT INTO proxies (url, origin, last_checked) VALUES ($1, $2, unixepoch())
     ON CONFLICT DO NOTHING`,
    [url, origin],
  )) > 0;
}

export async function aliveProxies(): Promise<ProxyRow[]> {
  return query<ProxyRow>(
    `SELECT * FROM proxies WHERE alive=1 AND fail_count < 3 ORDER BY latency_ms ASC, last_checked ASC`,
  );
}

async function updateProxyStatus(whereSql: string, key: number | string, ok: boolean, latency?: number) {
  if (ok)
    await run(
      `UPDATE proxies SET fail_count=0, alive=1, latency_ms=COALESCE($1, latency_ms), last_checked=unixepoch() WHERE ${whereSql}`,
      [latency ?? null, key],
    );
  else
    await run(
      `UPDATE proxies SET fail_count=fail_count+1, alive=CASE WHEN fail_count+1 >= 3 THEN 0 ELSE alive END, last_checked=unixepoch() WHERE ${whereSql}`,
      [key],
    );
}

export async function reportProxy(id: number, ok: boolean, latency?: number) {
  await updateProxyStatus(ok ? "id=$2" : "id=$1", id, ok, latency);
}

export async function reportProxyByUrl(url: string, ok: boolean, latency?: number) {
  await updateProxyStatus(ok ? "md5(url)=md5($2)" : "md5(url)=md5($1)", url, ok, latency);
}

export async function stats(): Promise<Record<string, number>> {
  const out: Record<string, number> = { urls: 0, proxies: 0, keywords: 0 };
  for (const r of await query<{ label: string; n: number }>(
    `SELECT label, COUNT(*)::int n FROM urls GROUP BY label`,
  )) {
    out[r.label] = r.n;
    out.urls += r.n;
  }
  out.proxies = (await one<{ n: number }>(`SELECT COUNT(*)::int n FROM proxies WHERE alive=1`))!.n;
  out.keywords = (await one<{ n: number }>(`SELECT COUNT(*)::int n FROM keywords`))!.n;
  return out;
}
