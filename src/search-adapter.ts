// Unified search adapter. Public searx.space instances first, then other engines;
// results are deduplicated by normalized URL.
import { $ } from "bun";
import { UA } from "./ua.ts";
import { engineBlocked, insertUrl, markEngineDown, normUrl, query } from "./db.ts";
import { nextProxy } from "./proxy.ts";
export interface SearchHit {
  url: string;
  title: string;
  content: string;
  source: string;
}
const SEARXNG_URL = process.env.SEARXNG_URL ?? "http://localhost:8888";
const SEARX_SPACE_URL = process.env.SEARX_SPACE_URL ?? "https://searx.space/";
const SCRAPLING_URL = process.env.SCRAPLING_URL ?? "http://localhost:8090";
const MOLI_BIN = process.env.MOLI_BIN ?? "moli";
const ENV_PROXIES = (process.env.PROXY_LIST ?? "").split(/[,\s]+/).filter(Boolean);
const LIMIT_MS = 45_000;
const PUBLIC_TIMEOUT_MS = 8_000;
let searxInstances: { urls: string[]; at: number } | null = null;

const keyPool = (raw: string | undefined): string[] =>
  (raw ?? "").split(",").map((k) => k.trim()).filter(Boolean);
const KEY_CURSOR = new Map<string, number>();

// API search berbayar: aktif hanya kalau key diisi di .env.
// PARALLEL_API_KEY / EXA_API_KEY / LEXMOUNT_API_KEY boleh berisi beberapa key dipisah koma.
// LEXMOUNT_PROJECT_ID dipasangkan per indeks; satu nilai dipakai untuk semua key.
const LEXMOUNT_URL = process.env.LEXMOUNT_URL ?? "https://api.lexmount.com/v1/search";
const LEXMOUNT_KEYS = keyPool(process.env.LEXMOUNT_API_KEY);
const LEXMOUNT_PROJECTS = keyPool(process.env.LEXMOUNT_PROJECT_ID);
const LEXMOUNT_HEADERS = LEXMOUNT_KEYS.map((key, i) => ({
  "x-api-key": key,
  "x-project-id": LEXMOUNT_PROJECTS[i] ?? LEXMOUNT_PROJECTS[0] ?? "",
})).filter((h) => h["x-project-id"]);
const PARALLEL_URL = process.env.PARALLEL_URL ?? "https://api.parallel.ai/v1/search";
const PARALLEL_HEADERS = keyPool(process.env.PARALLEL_API_KEY)
  .map((key) => ({ "x-api-key": key }));
const EXA_URL = process.env.EXA_URL ?? "https://api.exa.ai/search";
const EXA_HEADERS = keyPool(process.env.EXA_API_KEY)
  .map((key) => ({ "x-api-key": key }));

async function searxng(q: string, limit: number): Promise<SearchHit[]> {
  if (await engineBlocked("search:searxng")) return [];
  try {
    const res = await fetch(
      `${SEARXNG_URL}/search?${new URLSearchParams({ q, format: "json" })}`,
      { headers: UA, timeout: LIMIT_MS },
    );
    if (!res.ok) {
      await markEngineDown("search:searxng", `http ${res.status}`, res.status);
      return [];
    }
    const d = await res.json<{ results: { url: string; title?: string; content?: string }[] }>();
    return (d.results ?? []).slice(0, limit).map((r) => ({
      url: r.url, title: r.title ?? "", content: r.content ?? "", source: "searxng",
    }));
  } catch (e) {
    await markEngineDown("search:searxng", String(e));
    return [];
  }
}

function htmlText(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

async function searxSpaceUrls(): Promise<string[]> {
  if (searxInstances && Date.now() - searxInstances.at < 3_600_000) {
    return searxInstances.urls;
  }
  const endpoint = SEARX_SPACE_URL.endsWith(".json")
    ? new URL(SEARX_SPACE_URL)
    : new URL("data/instances.json", SEARX_SPACE_URL.endsWith("/") ? SEARX_SPACE_URL : `${SEARX_SPACE_URL}/`);
  const proxy = await nextProxy();
  const res = await fetch(endpoint, {
    ...(proxy ? { proxy } : {}),
    headers: UA,
    timeout: LIMIT_MS,
    signal: AbortSignal.timeout(LIMIT_MS),
  }).catch(() => fetch(endpoint, {
    headers: UA,
    timeout: LIMIT_MS,
    signal: AbortSignal.timeout(LIMIT_MS),
  }));
  if (!res.ok) throw new Error(`searx.space ${res.status}`);
  const d = await res.json<{ instances: Record<string, unknown> }>();
  const urls = [...new Set(
    Object.keys(d.instances ?? {})
      .map((u) => u.replace(/\/+$/, ""))
      .filter((u) => {
        try {
          const parsed = new URL(u);
          return /^https?:$/i.test(parsed.protocol) && !parsed.hostname.endsWith(".onion");
        } catch {
          return false;
        }
      }),
  )];
  searxInstances = { urls, at: Date.now() };
  return urls;
}

function parseSearxHtml(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const re = /<article[^>]+class="[^"]*result[^"]*"[\s\S]*?<\/article>/g;
  for (const m of html.matchAll(re)) {
    const a = /<h3[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(m[0]);
    if (!a) continue;
    const url = htmlText(a[1]);
    if (!/^https?:\/\//.test(url)) continue;
    const c = /<p[^>]+class="content"[^>]*>([\s\S]*?)<\/p>/i.exec(m[0]);
    hits.push({
      url,
      title: htmlText(a[2]),
      content: c ? htmlText(c[1]) : "",
      source: "public-searx",
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

// Semua instance dari searx.space dipakai; 429/challenge/0 hasil -> lanjut instance berikutnya.
async function publicSearxng(q: string, limit: number): Promise<SearchHit[]> {
  if (await engineBlocked("search:public-searx")) return [];
  try {
    const urls = await searxSpaceUrls();
    if (!urls.length) return [];
    const params = new URLSearchParams({
      q,
      categories: "",
      language: "all",
      time_range: "",
      safesearch: "0",
      theme: "simple",
    });
    const proxies = await searchProxies();
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    await Promise.all(urls.map(async (instance, i) => {
      try {
        const proxy = proxies.length ? proxies[i % proxies.length] : undefined;
        const res = await fetch(`${instance}/search?${params}`, {
          ...(proxy ? { proxy } : {}),
          headers: UA,
          timeout: PUBLIC_TIMEOUT_MS,
          signal: AbortSignal.timeout(PUBLIC_TIMEOUT_MS),
        });
        if (!res.ok) return;
        for (const h of parseSearxHtml(await res.text(), limit)) {
          const key = normUrl(h.url);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          hits.push(h);
        }
      } catch {
        // instance mati/challenge -> skip
      }
    }));
    if (!hits.length) await markEngineDown("search:public-searx", "no results (blocked/empty)");
    return hits;
  } catch (e) {
    await markEngineDown("search:public-searx", String(e));
    return [];
  }
}

function unwrapRedirect(raw: string): string | null {
  try {
    const u = new URL(raw.replace(/&amp;/g, "&"), "https://x.invalid");
    if (/bing\.com$/.test(u.hostname) && u.pathname === "/ck/a") {
      const enc = u.searchParams.get("u") ?? "";
      if (enc.startsWith("a1")) {
        const b64 = enc.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        return Buffer.from(b64, "base64").toString("utf-8");
      }
    }
    if (/duckduckgo\.com$/.test(u.hostname) && u.pathname === "/l/") {
      return u.searchParams.get("uddg");
    }
    return raw;
  } catch {
    return null;
  }
}

// Scrapling sidecar: /fetch plain tier (impersonate chrome) + optional proxy.
export async function sidecarFetch(url: string, proxy?: string | null): Promise<string | null> {
  try {
    const res = await fetch(`${SCRAPLING_URL}/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proxy ? { url, proxy } : { url }),
      timeout: LIMIT_MS,
    });
    if (!res.ok) return null;
    const d = await res.json<{ status?: number; html?: string }>();
    return d.status === 200 ? (d.html ?? null) : null;
  } catch {
    return null;
  }
}

// Bing via scrapling sidecar: IP host masih bersih untuk Bing (Google/DDG CAPTCHA).
async function bingDirect(q: string, limit: number): Promise<SearchHit[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=${limit}&mkt=id-ID`;
  const [proxy] = await searchProxies();
  const html = await sidecarFetch(url, proxy);
  if (!html) { await markEngineDown("search:scrapling", "bing via sidecar failed"); return []; }
  const hits: SearchHit[] = [];
  const re = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"/g;
  for (let m; (m = re.exec(html)) && hits.length < limit;) {
    const real = unwrapRedirect(m[1]);
    if (!real || !/^https?:/.test(real)) continue;
    hits.push({ url: real, title: "", content: "", source: "bing-scrapling" });
  }
  return hits;
}

// Proxy search: coba PROXY_LIST (.env) dulu, lalu fallback ke pool GitHub di DB.
let proxyCache: { urls: string[]; at: number } | null = null;
let proxyTask: Promise<string[]> | null = null;
async function checkProxyList(candidates: string[]): Promise<string[]> {
  const checked = await Promise.all(candidates.map(async (url) => {
    try {
      const code = (await $`curl -s -o /dev/null -w %{http_code} -x ${url} -m 8 https://duckduckgo.com/?q=test`.quiet().text()).trim();
      return code === "200" || code === "202" ? url : null;
    } catch {
      return null;
    }
  }));
  return checked.filter((u): u is string => !!u);
}
async function probeProxies(): Promise<string[]> {
  const envOk = await checkProxyList(ENV_PROXIES);
  if (envOk.length) return envOk;
  const rows = await query<{ url: string }>(
    `SELECT url FROM proxies WHERE alive=1 AND origin='pool' AND fail_count < 3 ORDER BY latency_ms ASC NULLS LAST, fail_count ASC LIMIT 30`,
  );
  return checkProxyList(rows.map((r) => r.url));
}
function searchProxies(): Promise<string[]> {
  // env-only proxies; no DB pool override.
  if (proxyCache && Date.now() - proxyCache.at < 300_000) return Promise.resolve(proxyCache.urls);
  return proxyTask ??= probeProxies()
    .then((urls) => (proxyCache = { urls, at: Date.now() }).urls)
    .finally(() => { proxyTask = null; });
}
let moliInFlight = 0;
async function moliFetch(url: string, proxy: string): Promise<string | null> {
  if (moliInFlight >= 2) return null; // tiap moli = satu browser; jangan OOM
  moliInFlight++;
  try {
    return await $`timeout ${Math.ceil(LIMIT_MS / 1000)} ${MOLI_BIN} fetch --http-proxy ${proxy} ${url} --dump html`.quiet().text();
  } catch {
    return null;
  } finally {
    moliInFlight--;
  }
}
async function ddgMoli(q: string, limit: number): Promise<SearchHit[]> {
  if (await engineBlocked("search:ddg")) return [];
  const url = `https://duckduckgo.com/?q=${encodeURIComponent(q)}`;
  const proxies = (await searchProxies()).slice(0, 2);
  if (!proxies.length) { await markEngineDown("search:ddg", "no alive proxy"); return []; }
  let fetched = false;
  for (const proxy of proxies) {
    const html = await moliFetch(url, proxy);
    if (!html) continue;
    fetched = true;
    const hits: SearchHit[] = [];
    const re = /<a[^>]+href="([^"]+)"[^>]*data-testid="result-title-a"/g;
    for (let m; (m = re.exec(html)) && hits.length < limit;) {
      const real = unwrapRedirect(m[1].replace(/&amp;/g, "&"));
      if (!real || !/^https?:/.test(real)) continue;
      hits.push({ url: real, title: "", content: "", source: "ddg-moli" });
    }
    if (hits.length) return hits;
  }
  if (!fetched) await markEngineDown("search:ddg", "moli fetch failed");
  return [];
}

type ApiRow = Record<string, unknown>;
interface ApiAttempt {
  data: ApiRow | null;
  status: number;
  error: string;
  retry: boolean;
}

async function apiAttempt(
  name: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<ApiAttempt> {
  try {
    const proxy = await nextProxy();
    const res = await fetch(url, {
      ...(proxy ? { proxy } : {}),
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      timeout: LIMIT_MS,
    });
    if (!res.ok) {
      const err = (await res.text()).slice(0, 120);
      console.error(`[search-api] ${name} http ${res.status} ${err}`);
      return {
        data: null,
        status: res.status,
        error: err || `http ${res.status}`,
        retry: res.status === 401 || res.status === 402 || res.status === 403 ||
          res.status === 429 || res.status >= 500,
      };
    }
    const data = await res.json<ApiRow>();
    return { data, status: res.status, error: data ? "" : "empty response", retry: false };
  } catch (e) {
    console.error(`[search-api] ${name}`, String(e));
    return { data: null, status: 0, error: String(e), retry: true };
  }
}

async function pooledSearch(
  name: string,
  url: string,
  headersList: Record<string, string>[],
  body: unknown,
): Promise<ApiRow | null> {
  if (!headersList.length) return null;
  const start = (KEY_CURSOR.get(name) ?? 0) % headersList.length;
  KEY_CURSOR.set(name, (start + 1) % headersList.length);
  let last: ApiAttempt = { data: null, status: 0, error: "no key", retry: false };
  for (let i = 0; i < headersList.length; i++) {
    const idx = (start + i) % headersList.length;
    last = await apiAttempt(name, url, headersList[idx], body);
    if (last.data) return last.data;
    if (!last.retry) break;
  }
  await markEngineDown(`search:${name}`, last.error, last.status);
  return null;
}

function apiHits(d: ApiRow | null, source: string, limit: number): SearchHit[] {
  const rows = ["results", "data", "web", "organic_results"]
    .map((k) => d?.[k])
    .find(Array.isArray) as ApiRow[] | undefined;
  const str = (v: unknown) => typeof v === "string" ? v : "";
  return (rows ?? []).slice(0, limit).map((r) => ({
    url: str(r.url ?? r.link ?? r.href),
    title: str(r.title ?? r.name),
    content: str(r.content ?? r.snippet ?? r.description ?? r.text ?? r.highlights ??
      (Array.isArray(r.excerpts) ? r.excerpts.join(" ") : "")),
    source,
  })).filter((h) => /^https?:/.test(h.url));
}

async function lexmount(q: string, limit: number): Promise<SearchHit[]> {
  const d = await pooledSearch("lexmount", LEXMOUNT_URL, LEXMOUNT_HEADERS, {
    query: q, limit, timeout_ms: 10_000, language: "en", region: "US",
  });
  return apiHits(d, "lexmount", limit);
}

async function parallel(q: string, limit: number): Promise<SearchHit[]> {
  const d = await pooledSearch("parallel", PARALLEL_URL, PARALLEL_HEADERS, {
    search_queries: [q],
    mode: "fast",
    advanced_settings: { max_results: limit },
  });
  return apiHits(d, "parallel", limit);
}

async function exa(q: string, limit: number): Promise<SearchHit[]> {
  const d = await pooledSearch("exa", EXA_URL, EXA_HEADERS, {
    query: q,
    type: "auto",
    numResults: limit,
    contents: { highlights: true },
  });
  return apiHits(d, "exa", limit);
}

const ALIASES: Record<string, string> = { duckduckgo: "ddg", bing: "scrapling" };

const ENGINE_CONFIGURED: Record<string, () => boolean> = {
  lexmount: () => LEXMOUNT_HEADERS.length > 0,
  parallel: () => PARALLEL_HEADERS.length > 0,
  exa: () => EXA_HEADERS.length > 0,
};

/** True jika minimal satu search engine terkonfigurasi dan tidak sedang cooldown/mati. */
export async function hasHealthySearchEngine(): Promise<boolean> {
  for (const e of ENGINES) {
    const configured = ENGINE_CONFIGURED[e.name]?.() ?? true;
    if (configured && !(await engineBlocked(`search:${e.name}`))) return true;
  }
  return false;
}

const ENGINES: { name: string; run: (q: string, limit: number) => Promise<SearchHit[]> }[] = [
  { name: "searxng", run: searxng },
  { name: "public-searx", run: publicSearxng },
  { name: "scrapling", run: bingDirect },
  { name: "ddg", run: ddgMoli },
  { name: "lexmount", run: lexmount },
  { name: "parallel", run: parallel },
  { name: "exa", run: exa },
];

export interface StreamHit extends SearchHit { isNew: boolean }

/** Search streaming: `public-searx` diprioritaskan; hasil engine lain ditahan
 *  sampai public selesai, lalu tetap di-yield. URL baru masuk DB (dedup). */
export async function* searchStream(
  q: string,
  { limit = 10, engine }: { limit?: number; engine?: string } = {},
): AsyncGenerator<StreamHit> {
  const pool = engine
    ? ENGINES.filter((e) => e.name === (ALIASES[engine] ?? engine))
    : ENGINES;
  const chosen: typeof ENGINES = [];
  for (const e of pool) if (!(await engineBlocked(`search:${e.name}`))) chosen.push(e);
  if (!chosen.length) return; // semua engine terkait sedang cooldown
  const priorityName = "public-searx";
  const prioritize = !engine && chosen.some((e) => e.name === priorityName);
  const ordered = prioritize
    ? [
        chosen.find((e) => e.name === priorityName)!,
        ...chosen.filter((e) => e.name !== priorityName),
      ]
    : chosen;
  const seen = new Set<string>();
  const queue: StreamHit[] = [];
  const deferred: StreamHit[] = [];
  let priorityDone = !prioritize;
  let notify: (() => void) | null = null;
  let done = 0;
  const push = (h: SearchHit) => {
    const key = normUrl(h.url);
    if (!key || seen.has(key)) return;
    seen.add(key);
    const hit = { ...h };
    if (!priorityDone && h.source !== priorityName) deferred.push(hit);
    else queue.push(hit);
    notify?.();
    notify = null;
  };
  const runners = ordered.map((e) =>
    e.run(q, limit)
      .then((hits) => { for (const h of hits) push(h); })
      .catch(() => {})
      .finally(() => {
        if (e.name === priorityName && !priorityDone) {
          priorityDone = true;
          queue.push(...deferred.splice(0));
        }
        done++;
        notify?.();
        notify = null;
      }),
  );
  while (done < ordered.length || queue.length || deferred.length) {
    if (!queue.length) await new Promise<void>((r) => { notify = r; });
    while (queue.length) {
      const h = queue.shift()!;
      h.isNew = await insertUrl(h.url, `search:${q}`, "search", 0);
      yield h;
    }
  }
  await Promise.allSettled(runners); // rapikan error mesin
}

/** Collection helper di atas stream (kompat lama). */
export async function search(
  q: string,
  opts: { limit?: number; engine?: string } = {},
): Promise<SearchHit[]> {
  const hits: SearchHit[] = [];
  for await (const h of searchStream(q, opts)) hits.push(h);
  return hits;
}

/** Kombinasi keyword acak -> query pencarian (selalu diacak). */
export function keywordQueries(terms: string[], perTerm = 3): string[] {
  const patterns = [
    (k: string) => `situs ${k} gacor`,
    (k: string) => `link alternatif ${k}`,
    (k: string) => `${k} daftar slot gacor deposit`,
    (k: string) => `judol ${k} terbaru`,
    (k: string) => `${k} slot deposit pulsa tanpa potongan`,
  ];
  const shuffled = [...terms].sort(() => Math.random() - 0.5);
  const qs: string[] = [];
  for (const [i, k] of shuffled.entries()) {
    const pat = patterns[i % patterns.length];
    qs.push(pat(k));
    if (i > 0 && i % 2 === 0) {
      const pair = [shuffled[i], shuffled[(i * 7 + 3) % shuffled.length]]
        .sort(() => Math.random() - 0.5).join(" ");
      qs.push(`${pair} slot`);
    }
  }
  return [...new Set(qs)];
}
