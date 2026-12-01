// Web fetch: plain Bun fetch first, Scrapling sidecar only on bot/challenge.
// Sidecar escalation (Fetcher -> StealthyFetcher) lives in Python.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { UA } from "./ua.ts";
import { engineBlocked, markEngineDown } from "./db.ts";
import { nextProxy, markProxyResult, fetchWithProxy } from "./proxy.ts";

export interface FetchResult {
  html: string | null;
  finalUrl: string;
  status: number; // http code or 0 on network failure
  via: "plain" | "scrapling";
  contentType: string;
  dnsNotFound?: boolean;
}

const SCRAPLING_URL = process.env.SCRAPLING_URL ?? "http://localhost:8090";
const CHALLENGE_MARKERS = [
  "captcha", "hcaptcha", "cf-challenge", "challenge-platform",
  "just a moment", "verifying you are human", "anubis", "within.website",
];
const ALLOW_PRIVATE_FETCH = process.env.ALLOW_PRIVATE_FETCH === "1";
const BLOCKED_HOST = /(^|\.)(localhost|local|internal|lan|home|localdomain)$|metadata\.google\.internal$/i;

function privateAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateAddress(v.slice(7));
  if (isIP(v) === 4) {
    const p = v.split(".").map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19)) ||
      p[0] >= 224;
  }
  if (v.startsWith("::")) return true; // unspecified, loopback, IPv4-mapped/compatible
  return v.startsWith("fc") || v.startsWith("fd") ||
    v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") ||
    v.startsWith("feb") || v.startsWith("ff");
}

const DNS_NOT_FOUND_CODES = new Set(["ENOTFOUND", "EAI_NONAME", "ENODATA"]);
const DNS_CACHE_TTL_MS = 300_000;
const DNS_CACHE_MAX = 5_000;
type TargetCheck = "ok" | "blocked" | "dns_not_found";
const dnsCache = new Map<string, { result: TargetCheck; at: number }>();

function cacheDns(host: string, result: TargetCheck): TargetCheck {
  if (dnsCache.size >= DNS_CACHE_MAX) {
    const oldest = dnsCache.keys().next().value;
    if (oldest !== undefined) dnsCache.delete(oldest);
  }
  dnsCache.set(host, { result, at: Date.now() });
  return result;
}

/** Tolak target privat/loopback/link-local sebelum fetch (basic SSRF guard) & deteksi DNS tidak ditemukan. */
async function checkTarget(raw: string): Promise<TargetCheck> {
  if (ALLOW_PRIVATE_FETCH) return "ok";
  let u: URL;
  try { u = new URL(raw); } catch { return "blocked"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "blocked";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || BLOCKED_HOST.test(host)) return "blocked";
  if (isIP(host)) return privateAddress(host) ? "blocked" : "ok";
  const cached = dnsCache.get(host);
  if (cached && Date.now() - cached.at < DNS_CACHE_TTL_MS) return cached.result;
  try {
    const addrs = await lookup(host, { all: true });
    if (addrs.length === 0) return cacheDns(host, "dns_not_found");
    return cacheDns(host, addrs.every((a) => !privateAddress(a.address)) ? "ok" : "blocked");
  } catch (e) {
    const code = (e as { code?: string })?.code ?? "";
    return cacheDns(host, DNS_NOT_FOUND_CODES.has(code) ? "dns_not_found" : "blocked");
  }
}

function blocked(url: string, via: "plain" | "scrapling", dnsNotFound = false): FetchResult {
  return { html: null, finalUrl: url, status: 0, via, contentType: "", ...(dnsNotFound ? { dnsNotFound: true } : {}) };
}

function looksLikeBot(status: number, html: string | null): boolean {
  if (!html) return true;
  if (status === 403 || status === 429 || status === 503) return true;
  const head = html.slice(0, 4000).toLowerCase();
  return CHALLENGE_MARKERS.some((marker) => head.includes(marker));
}

const HTML_CT_RE = /^(?:text\/html|text\/plain|application\/xhtml\+xml)$/i;

/** Konten yang layak diklasifikasi: HTML atau teks biasa; tipe kosong = belum diketahui. */
export function isHtmlOrText(contentType: string): boolean {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  return !ct || HTML_CT_RE.test(ct);
}

async function bunFetch(url: string): Promise<FetchResult> {
  try {
    const res = await fetchWithProxy(url, { headers: UA, redirect: "follow", timeout: 20_000 });
    const contentType = res.headers.get("content-type") ?? "";
    return {
      html: res.status === 200 && isHtmlOrText(contentType) ? await res.text() : null,
      finalUrl: res.url || url,
      status: res.status,
      via: "plain",
      contentType,
    };
  } catch {
    return { html: null, finalUrl: url, status: 0, via: "plain", contentType: "" };
  }
}

async function postScrapling(url: string, proxy?: string): Promise<FetchResult | null> {
  const res = await fetch(`${SCRAPLING_URL}/fetch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(proxy ? { url, proxy } : { url }),
    timeout: 60_000,
  });
  if (!res.ok) {
    await markEngineDown("fetch:scrapling", `http ${res.status}`, res.status);
    return { html: null, finalUrl: url, status: res.status, via: "scrapling", contentType: "" };
  }
  const d = await res.json<{ html?: string; final_url?: string; status?: number; content_type?: string }>();
  return {
    html: d.html ?? null,
    finalUrl: d.final_url ?? url,
    status: d.status ?? 200,
    via: "scrapling",
    contentType: d.content_type ?? "",
  };
}

async function scraplingFetch(url: string): Promise<FetchResult> {
  if (await engineBlocked("fetch:scrapling")) return { html: null, finalUrl: url, status: 0, via: "scrapling", contentType: "" };
  try {
    const proxy = await nextProxy();
    const first = await postScrapling(url, proxy);
    if (!first) return { html: null, finalUrl: url, status: 0, via: "scrapling", contentType: "" };
    if (proxy && first.status === 0) {
      await markProxyResult(proxy, false);
      const direct = await postScrapling(url);
      return direct ?? first;
    }
    if (proxy && first.status > 0) void markProxyResult(proxy, true);
    return first;
  } catch (e) {
    await markEngineDown("fetch:scrapling", String(e));
    return { html: null, finalUrl: url, status: 0, via: "scrapling", contentType: "" };
  }
}

/** Cheap fetch first; escalate to Scrapling when blocked or no body. */
export async function fetchPage(url: string): Promise<FetchResult> {
  const initial = await checkTarget(url);
  if (initial !== "ok") return blocked(url, "plain", initial === "dns_not_found");
  const plain = await bunFetch(url);
  const redir = await checkTarget(plain.finalUrl);
  if (redir !== "ok") return blocked(plain.finalUrl, "plain", redir === "dns_not_found");
  if (!isHtmlOrText(plain.contentType)) return plain;
  if (!looksLikeBot(plain.status, plain.html)) return plain;
  const stealth = await scraplingFetch(url);
  if (stealth.html) {
    const stealthTarget = await checkTarget(stealth.finalUrl);
    if (stealthTarget !== "ok") return blocked(stealth.finalUrl, "scrapling", stealthTarget === "dns_not_found");
  }
  return stealth.html ? stealth : plain;
}
