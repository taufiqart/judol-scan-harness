// Proxy management: PROXY_LIST env seed + internet pool harvester + health check.
import { insertProxy, reportProxy, reportProxyByUrl, query } from "./db.ts";

const POOL_URLS = (
  process.env.PROXY_POOL_URLS ??
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt,https://raw.githubusercontent.com/monosans/ipfs-proxy-list/main/proxy-list/http.txt"
).split(",").map((s) => s.trim()).filter(Boolean);

export async function seedFromEnv() {
  const list = (process.env.PROXY_LIST ?? "").split(/[,\s]+/).filter(Boolean);
  for (const url of list) await insertProxy(url, "env");
}

export async function harvestPool() {
  for (const src of POOL_URLS) {
    try {
      const res = await fetch(src, { timeout: 30_000 });
      if (!res.ok) continue;
      const text = await res.text();
      let added = 0;
      for (const line of text.split("\n")) {
        const ip = line.trim();
        if (!ip || ip.includes("#")) continue;
        if (await insertProxy(ip.startsWith("http") ? ip : `http://${ip}`, "pool")) added++;
      }
      if (added) console.log(`[proxy] +${added} from ${src.split("/").slice(-2, -1)[0]}`);
    } catch { /* pool source down, next */ }
  }
}

export async function checkProxies(sample = 20) {
  // refresh candidate list: try oldest first so all get cycled
  const all = await query<{ id: number; url: string }>(
    `SELECT id, url FROM proxies WHERE alive=1 AND fail_count < 3 ORDER BY last_checked ASC LIMIT $1`,
    [sample],
  );
  await Promise.all(
    all.map(async ({ id, url }) => {
      const t0 = performance.now();
      try {
        // test target must be http (proxies are http); use a stable endpoint
        const res = await fetch("http://example.com/", { proxy: url, timeout: 8_000 });
        await reportProxy(id, res.ok, Math.round(performance.now() - t0));
      } catch {
        await reportProxy(id, false);
      }
    }),
  );
  aliveCache = null;
}

let aliveCache: { urls: string[]; at: number } | null = null;
let proxyIdx = 0;

/** Daftar proxy hidup dari DB (prioritas env, lalu pool GitHub), di-cache 60 detik. */
export async function getAliveProxyUrls(): Promise<string[]> {
  if (aliveCache && Date.now() - aliveCache.at < 60_000) return aliveCache.urls;
  const rows = await query<{ url: string }>(
    `SELECT url FROM proxies WHERE alive=1 AND fail_count < 3
     ORDER BY CASE origin WHEN 'env' THEN 0 ELSE 1 END, latency_ms ASC NULLS LAST, fail_count ASC
     LIMIT 50`,
  );
  aliveCache = { urls: rows.map((r) => r.url), at: Date.now() };
  return aliveCache.urls;
}

/** Ambil satu proxy berikutnya secara round-robin (env/pool DB). */
export async function nextProxy(): Promise<string | undefined> {
  const urls = await getAliveProxyUrls();
  if (!urls.length) return undefined;
  return urls[proxyIdx++ % urls.length];
}

/** Catat hasil pemakaian proxy; proxy gagal langsung dikeluarkan dari cache memori & ditandai di DB. */
export async function markProxyResult(proxyUrl: string | undefined, ok: boolean, latencyMs?: number) {
  if (!proxyUrl) return;
  if (!ok && aliveCache) {
    aliveCache.urls = aliveCache.urls.filter((u) => u !== proxyUrl);
  }
  await reportProxyByUrl(proxyUrl, ok, latencyMs).catch(() => {});
}

/** Fetch via proxy dengan auto-switch saat proxy gagal, lalu fallback direct jika semua proxy gagal. */
export async function fetchWithProxy(
  input: string | URL,
  init: RequestInit & { timeout?: number } = {},
  maxProxies = 2,
): Promise<Response> {
  const tried = new Set<string>();
  for (let i = 0; i < maxProxies; i++) {
    const proxy = await nextProxy();
    if (!proxy || tried.has(proxy)) break;
    tried.add(proxy);
    const t0 = performance.now();
    try {
      const res = await fetch(input, { ...init, proxy });
      void markProxyResult(proxy, true, Math.round(performance.now() - t0));
      return res;
    } catch {
      await markProxyResult(proxy, false);
    }
  }
  return fetch(input, init);
}



