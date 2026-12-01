// Worker loop PRD host-centric: claim atomik per host, verdict per host,
// miss counter + focus shift, kuota N internal per host, dedupe konten,
// retry berbatas untuk WAF/network, edge + evidence graph.
import {
  query, one, run, claimOne, releaseOne, recoverLease, updateUrl, enqueue, insertUrl, upsertHost,
  hostVerdict, setHostVerdict, bumpMiss, stopHost, dropHostPending, boostNeighbors,
  useInternalSlot, internalQueued, insertEdge, insertEvidenceLink, normHost, isStaticAssetUrl, type UrlRow,
} from "./db.ts";
import { fetchPage, isHtmlOrText } from "./fetcher.ts";
import { classify, titleOf, looksJudolUrl } from "./classifier.ts";

const MAX_INTERNAL = Number(process.env.MAX_INTERNAL_PER_HOST ?? 5); // R12: N internal/host
const MISS_LIMIT = Number(process.env.HOST_MISS_LIMIT ?? 3); // R5: clean host miss -> fokus shift
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 3);
const nowSec = () => Math.floor(Date.now() / 1000);

const PRI_INTERNAL = 30; // link internal dari host judol
const PRI_EXTERNAL = 20; // promo external dari host judol
const PRI_JUDOL_URL = 10; // URL berpola judol (palang depan)

function extractLinks(html: string, baseUrl: string): { href: string; host: string; sameHost: boolean }[] {
  const out = new Map<string, { href: string; host: string; sameHost: boolean }>();
  let base: URL;
  try { base = new URL(baseUrl); } catch { return []; }
  const re = /href\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const u = new URL(m[1], base);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      u.hash = "";
      const host = normHost(u.href);
      const sameHost = host === base.hostname || base.hostname.endsWith("." + host) || host.endsWith("." + base.hostname);
      // same-host atau berpola judol saja; batasi blast radius crawl
      if (isStaticAssetUrl(u.href)) continue;
      if (!out.has(u.href)) out.set(u.href, { href: u.href, host, sameHost });
    } catch { /* malformed */ }
  }
  return [...out.values()];
}

function extractExternalPromos(html: string, baseUrl: string): string[] {
  // judol promos live on other domains: look for link patterns in onclick/redirects/text
  const out = new Set<string>();
  const re = /https?:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}[^\s"'<>)]*/gi;
  let m: RegExpExecArray | null;
  const text = html.slice(0, 300_000);
  let baseHost = "";
  try { baseHost = new URL(baseUrl).hostname.toLowerCase(); } catch { /* skip */ }
  while ((m = re.exec(text))) {
    try {
      const u = new URL(m[0]);
      if (u.hostname.toLowerCase() === baseHost) continue;
      if (isStaticAssetUrl(u.href)) continue;
      if (looksJudolUrl(u.href)) out.add(u.href);
    } catch { /* skip */ }
  }
  return [...out];
}

// Dedupe konten (R17): hash teks ternormalisasi, bukan HTML mentah.
function contentHash(html: string): string {
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return new Bun.CryptoHasher("sha1").update(text).digest("hex");
}

export async function processOne(row: UrlRow): Promise<string> {
  if (isStaticAssetUrl(row.url)) {
    await updateUrl(row.id, { status: "skipped", skip_reason: "static_asset", fetched_at: nowSec() });
    return "skipped static_asset";
  }
  const host = row.host ?? normHost(row.url);
  await upsertHost(host, row.discovered_from ?? "seed");
  const res = await fetchPage(row.url);
  if (res.dnsNotFound) {
    await updateUrl(row.id, { status: "skipped", skip_reason: "dns_not_found", fetched_at: nowSec() });
    await stopHost(host, "dead_end");
    await dropHostPending(host, "host_dns_not_found");
    return "skipped dns_not_found";
  }
  if (!isHtmlOrText(res.contentType)) {
    await updateUrl(row.id, { status: "skipped", skip_reason: "static_content_type", fetched_at: nowSec() });
    return `skipped static_content_type (${res.contentType})`;
  }
  const title = res.html ? titleOf(res.html) : "";
  const verdict = await classify(row.url, res.html, res.status, res.via, title);
  const label = verdict.label;

  // Retry berbatas: WAF/network gagal -> kembalikan antre, sampai MAX_ATTEMPTS.
  const softFail = !res.html && (label === "waf_blocked" || (label === "error" && res.status === 0));
  if (softFail) {
    if (row.attempts < MAX_ATTEMPTS) {
      await releaseOne(row.id);
      return `retry (${label}, http=${res.status}, via=${res.via}, attempt=${row.attempts}/${MAX_ATTEMPTS})`;
    }
    await updateUrl(row.id, {
      status: "done", label, score: 0,
      evidence: JSON.stringify(verdict.evidence), fetched_at: nowSec(),
    });
    await stopHost(host, "dead_end"); // host tidak bisa dijangkau -> dead end
    await dropHostPending(host, "host_dead_end");
    return `${label} -> host dead_end (attempt=${row.attempts})`;
  }

  // Dedupe konten: halaman sama (hash sama) jangan diproses dua kali.
  const chash = res.html ? contentHash(res.html) : null;
  if (chash) {
    const dup = await one<{ id: number; url: string }, [string, number]>(
      `SELECT id, url FROM urls WHERE content_hash=$1 AND id!=$2 AND label='judol' LIMIT 1`,
      [chash, row.id],
    );
    if (dup) {
      await updateUrl(row.id, {
        status: "done", label: "duplicate", score: 0,
        skip_reason: "duplicate", content_hash: chash, content_len: res.html?.length ?? 0,
        evidence: JSON.stringify({ duplicate_of: dup.url, ...verdict.evidence }),
        fetched_at: nowSec(),
      });
      return `duplicate of ${dup.url.slice(0, 60)}`;
    }
  }

  let enqueued = 0;
  let skippedInternal = 0;
  if (res.html) {
    const links = extractLinks(res.html, row.url);
    const judged = label === "judol"; // LLM clean menang; skor learned tinggi tidak cukup

    for (const { href, host: toHost } of links) await insertEdge(host, toHost, "link", row.url);
    for (const { href } of links) await insertEvidenceLink(href, host);

    if (judged) {
      await setHostVerdict(host, "judol");
      await boostNeighbors(host); // fokus shift: tetangga host judol dinaikkan prioritasnya
      // internal: kuota N per host
      for (const { href, sameHost } of links) {
        if (sameHost) {
          if (await internalQueued(host) >= MAX_INTERNAL) {
            await insertUrl(href, row.url, "crawl", 0, false);
            skippedInternal++;
          } else if (await enqueue(href, row.url, "internal", PRI_INTERNAL, row.depth + 1)) {
            await useInternalSlot(host);
            enqueued++;
          }
        } else {
          // external hanya jika berpola judol (sudah difilter di extractLinks)
          const pri = looksJudolUrl(href) ? PRI_JUDOL_URL : PRI_EXTERNAL;
          if (await enqueue(href, row.url, "external", pri, row.depth + 1)) enqueued++;
        }
      }
      // promo external dari teks/onclick
      for (const href of extractExternalPromos(res.html, row.url)) {
        if (await enqueue(href, row.url, "external", PRI_JUDOL_URL, row.depth + 1)) enqueued++;
        await insertEdge(host, normHost(href), "link", row.url);
      }
    } else if (label === "clean") {
      // clean: link disimpan (skipped), bukan diekspand; miss -> fokus shift
      const hostState = await hostVerdict(host);
      const nonJudol = hostState !== "judol" && hostState !== "stopped" && hostState !== "dead_end";
      const miss = nonJudol ? await bumpMiss(host, verdict.score >= 4) : 0;
      for (const { href, sameHost } of links) {
        await insertUrl(href, row.url, "crawl", 0, false);
        if (sameHost) await run(`UPDATE urls SET skip_reason='host_clean' WHERE url=$1 AND status='skipped'`, [href]);
      }
      if (nonJudol && miss >= MISS_LIMIT) {
        await stopHost(host, "stopped");
        await dropHostPending(host, "host_miss_limit");
      }
    }
  }

  await updateUrl(row.id, {
    status: "done", label, score: verdict.score,
    evidence: JSON.stringify(verdict.evidence),
    title, content_len: res.html?.length ?? 0, content_hash: chash,
    fetched_at: nowSec(),
  });
  return `${label} (score=${verdict.score}, via=${res.via}, +${enqueued} enq, ${skippedInternal} cap)`;
}

let lastRecover = 0;
export async function workerLoop(workerId: number, stop: { stopped: boolean }) {
  while (!stop.stopped) {
    const now = Date.now();
    if (now - lastRecover > 60_000) {
      await recoverLease(); // lease > 300s kembali pending, maksimal 1x/menit/proses
      lastRecover = now;
    }
    const row = await claimOne();
    if (!row) {
      await Bun.sleep(2000);
      continue;
    }
    try {
      const note = await processOne(row);
      console.log(`[w${workerId}] ${row.url.slice(0, 80)} -> ${note}`);
    } catch (e) {
      console.error(`[w${workerId}] error ${row.url}: ${e}`);
      await updateUrl(row.id, {
        status: "done", label: "error",
        evidence: JSON.stringify({ http: 0, via: "worker", error: String(e) }),
        fetched_at: nowSec(),
      });
    }
  }
}
