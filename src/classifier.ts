// Classifier: keyword score -> LLM verdict (OpenAI-compatible) + knowledge loop.
import { query, run, engineBlocked, insertSeedQueries, markEngineDown } from "./db.ts";
import { NO_DECISION, NO_LLM, PURE_NLP } from "./flags.ts";

const LLM_BASE_URL = process.env.LLM_BASE_URL;
const LLM_API_KEY = process.env.LLM_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL;

const LEARN_ROOT_RE =
  /(slot|judi|judol|togel|toto|casino|poker|bet|gacor|maxwin|deposit|depo|rtp|withdraw|situs|link alternatif|jackpot|pragmatic|pulsa|bonus|daftar|login|win)/i;
const LEARN_NONLATIN_RE = /[^\x00-\x7f]/;
const LEARN_DENY: Record<string, true> = {
  uptodown: true, apk: true, xapk: true, apkpure: true, "mobile legends": true,
  click: true, ideal: true, dana: true, choice: true, evolution: true,
  "royal dream": true, "higgs domino": true, "higgs games": true,
  "higgs games island": true, "higgs domino global": true,
  "higgs domino island": true, "teen patti": true, "domino qiuqiu": true,
  "qiu qiu": true, "pubg mobile": true, ovo: true, gopay: true, payme: true,
  upi: true, interac: true, android: true, download: true, app: true,
  apps: true, game: true, games: true, ios: true, windows: true,
  favicon: true, robots: true, sitemap: true, here: true, "read more": true,
  home: true, beranda: true, result: true, rewards: true,
};
function usefulLearned(term: string): boolean {
  return term.length >= 4 && !(term in LEARN_DENY) &&
    (LEARN_ROOT_RE.test(term) || LEARN_NONLATIN_RE.test(term));
}
const SEED_KEYWORDS: [string, number][] = [
  ["slot", 3], ["slot gacor", 5], ["gacor", 4], ["judi", 3], ["judi online", 5],
  ["situs judi", 5], ["slot777", 5], ["slot88", 5], ["maxwin", 4], ["scatter", 3],
  ["rtp", 2], ["rtp live", 4], ["deposit pulsa", 4], ["withdraw", 2],
  ["bonus new member", 4], ["situs toto", 5], ["toto togel", 5], ["togel", 4],
  ["dewa slot", 5], ["king slot", 4], ["agen slot", 4], ["bandar judi", 5],
  ["daftar idn slot", 5], ["jp 88", 4], ["megasloto", 5], ["mahjong ways", 3],
];

for (const [term, weight] of SEED_KEYWORDS)
  await run(`INSERT INTO keywords (term, weight, origin) VALUES ($1, $2, 'seed') ON CONFLICT DO NOTHING`, [term, weight]);

export interface Verdict {
  label: "judol" | "clean" | "waf_blocked" | "error";
  score: number;
  evidence: { keywords: Record<string, number>; llm?: string; http: number; via: string };
}

async function keywordScore(text: string): Promise<{ score: number; hits: Record<string, number> }> {
  const hits: Record<string, number> = {};
  let score = 0;
  const lower = text.toLowerCase();
  const terms = await query<{ term: string; weight: number }>(
    `SELECT term, weight FROM keywords WHERE origin IN ('seed','manual')`,
  );
  for (const { term, weight } of terms) {
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    const n = (lower.match(re) ?? []).length;
    if (n > 0) {
      hits[term] = n;
      score += Math.min(n, 3) * weight;
    }
  }
  return { score, hits };
}

const URL_JUDOL_RE =
  /(^|[.-])(slot|slots|togel|toto|judi|bet|casino|poker|gacor|dewa|king|situs)($|[.-])/i;

export function looksJudolUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return URL_JUDOL_RE.test(host);
  } catch {
    return false;
  }
}

const DEC_URL = process.env.DECISION_AI_URL;
const DEC_KEY = process.env.DECISION_AI_API_KEY;
const DEC_MODEL = process.env.DECISION_AI_MODEL;
const DEC_THRESHOLD = Number(process.env.DECISION_JUDOL_THRESHOLD ?? 0.5);
const DEC_STATE_CHARS = 3000; // konten web dikirim ke decision AI

const LEARN_BATCH = Math.max(1, Number(process.env.LEARN_BATCH ?? 20));
const LEARN_FLUSH_MS = Number(process.env.LEARN_FLUSH_MS ?? 3000);
const LEARN_SNIPPET = 1200; // per-halaman dalam batch; halaman sendirian dapat 8000
interface ParseResult { pages?: { i: number; keywords?: string[]; search_queries?: string[] }[]; }

const LEARN_PROMPT = (pages: string, n: number, kw: string) => `You are mining ${n} confirmed online-gambling (judol) web pages for intelligence.

Known judol keywords (learned): ${kw}

Pages below are numbered [i]. Return STRICT JSON only:
{"pages":[{"i":<number>,"keywords":["new judol brand/keyword clues from that page not already known"],"search_queries":["3-5 Indonesian search engine queries to FIND SIMILAR judol sites"]}]}
Rules:
- Every page 0..${n - 1} appears exactly once.

${pages}`;

// Batch learning: halaman judol dikumpulkan, satu chat request per batch.
interface LearnItem { url: string; title: string; text: string; }
const learnQueue: LearnItem[] = [];
let learnTimer: ReturnType<typeof setTimeout> | null = null;
let learning = false;

function enqueueLearn(url: string, title: string, text: string) {
  if (NO_LLM) return;
  learnQueue.push({ url, title: title || url, text });
  if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) return;
  if (learnQueue.length >= LEARN_BATCH) learnFlush();
  else learnTimer ??= setTimeout(learnFlush, LEARN_FLUSH_MS);
}

async function learnFlush() {
  if (NO_LLM) return;
  if (learning || !learnQueue.length) return;
  if (await engineBlocked("llm")) { learnTimer ??= setTimeout(learnFlush, LEARN_FLUSH_MS); return; }
  learning = true;
  if (learnTimer) { clearTimeout(learnTimer); learnTimer = null; }
  const items = learnQueue.splice(0, LEARN_BATCH);
  console.error(`[learn-flush] ${items.length} pages`);
  try {
    const n = items.length;
    const pages = items.map((it, i) =>
      `[${i}] url: ${it.url}\ntitle: ${it.title}\n\n"""${it.text.slice(0, n === 1 ? 8000 : LEARN_SNIPPET)}"""`
    ).join("\n\n");
    const res = await fetch(`${LLM_BASE_URL!.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${LLM_API_KEY}` },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: "system", content: "Return strict JSON only. No markdown." },
          { role: "user", content: LEARN_PROMPT(pages, n, await learnedTerms()) },
        ],
        temperature: 0,
        // model "free" reasoning model; tanpa ini token habis di reasoning_content, content kosong.
        reasoning: { enabled: false },
        response_format: { type: "json_object" },
      }),
      timeout: 180_000,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error("[learn-flush] http", res.status, body.slice(0, 120));
      await markEngineDown("llm", body || `http ${res.status}`, res.status);
      return;
    }
    const d = await res.json<{ choices: { message: { content: string } }[]; usage?: { completion_tokens?: number } }>();
    const finish = (d.choices?.[0] as { finish_reason?: string } | undefined)?.finish_reason;
    if (finish) console.error(`[learn-flush] finish=${finish} completion=${d.usage?.completion_tokens}`);
    const raw = d.choices?.[0]?.message?.content ?? "{}";
    let parsed: ParseResult;
    try {
      parsed = JSON.parse(raw) as ParseResult;
    } catch {
      console.error(`[learn-flush] parse fail, raw len=${raw.length} tail=${raw.slice(-160)}`);
      return;
    }
    const byI = new Map(parsed.pages?.filter((r) => Number.isInteger(r.i)).map((r) => [r.i, r]));
    for (const [i, it] of items.entries()) {
      const r = byI.get(i);
      if (!r) continue; // halaman yang tak kembali dijawab = tidak di-learn
      await learnKeywords(it.url, r.keywords ?? []);
      if (r.search_queries?.length) await insertSeedQueries(r.search_queries, it.url);
    }
  } catch (e) {
    console.error("[learn-flush error]", String(e));
    await markEngineDown("llm", String(e));
  } finally {
    learning = false;
    if (learnQueue.length >= LEARN_BATCH) learnFlush();
    else if (learnQueue.length) learnTimer ??= setTimeout(learnFlush, LEARN_FLUSH_MS);
  }
}

// Verdict cepat per URL: konten web -> decision model (systemone, jawaban skor noul).
async function decisionVerdict(title: string, text: string): Promise<number | null> {
  if (NO_DECISION || !DEC_URL || !DEC_KEY || !DEC_MODEL || await engineBlocked("decision-ai")) return null;
  try {
    const res = await fetch(`${DEC_URL.replace(/\/$/, "")}/v1/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DEC_KEY}` },
      body: JSON.stringify({
        model: DEC_MODEL,
        state: `Page title: ${title}\n\n${text.slice(0, DEC_STATE_CHARS)}`,
        questions: {
          is_judol: {
            type: "noul",
            instructions:
              "Does this page promote online gambling (slots, togel, betting, casino), possibly disguised as novel/anime/streaming/game content carrying judol ads or redirects? Score 1 = definitely gambling promotion, 0 = definitely not.",
          },
        },
      }),
      timeout: 30_000,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (/FreeUsageLimitError|free usage limit/i.test(body)) console.error("[decision] free usage limit reached");
      else console.error(`[decision] http ${res.status} ${body.slice(0, 120)}`);
      await markEngineDown("decision-ai", body || `http ${res.status}`, res.status);
      return null;
    }
    const d = await res.json<{ answers?: { is_judol?: { noul?: number } } }>();
    const n = d.answers?.is_judol?.noul;
    return typeof n === "number" ? n : null;
  } catch (e) {
    await markEngineDown("decision-ai", String(e));
    return null;
  }
}

// Fallback saat decision AI kena limit/error: LLM OpenAI-compatible.
async function llmVerdict(title: string, text: string): Promise<number | null> {
  if (NO_LLM || !LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) return null;
  if (engineBlocked("llm")) return null;
  try {
    const res = await fetch(`${LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${LLM_API_KEY}` },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages: [
          { role: "system", content: "Reply with strict JSON only: {\"score\": number 0..1}. No markdown." },
          { role: "user", content: `Page title: ${title}\n\n${text.slice(0, DEC_STATE_CHARS)}\n\nScore 1 if this page promotes online gambling (slots, togel, betting, casino), 0 if not.` },
        ],
        temperature: 0,
        reasoning: { enabled: false },
        response_format: { type: "json_object" },
      }),
      timeout: 30_000,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(`[llm-verdict] http ${res.status} ${body.slice(0, 120)}`);
      await markEngineDown("llm", body || `http ${res.status}`, res.status);
      return null;
    }
    const d = await res.json<{ choices?: { message?: { content?: string } }[] }>();
    const raw = d.choices?.[0]?.message?.content ?? "";
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const parsed: unknown = JSON.parse(m[0]);
    if (!parsed || typeof parsed !== "object" || !("score" in parsed) || typeof parsed.score !== "number") return null;
    const n = parsed.score;
    return n >= 0 && n <= 1 ? n : null;
  } catch (e) {
    console.error("[llm-verdict]", String(e));
    await markEngineDown("llm", String(e));
    return null;
  }
}


export async function classify(
  url: string,
  html: string | null,
  status: number,
  via: string,
  title = "",
): Promise<Verdict> {
  if (!html) {
    const label = status === 403 || status === 429 || status === 503 || status === 0
      ? "waf_blocked"
      : "error";
    return { label, score: 0, evidence: { keywords: {}, http: status, via } };
  }
  const text = htmlToText(html);
  const { score, hits } = await keywordScore(text + " " + title);
  const decision = await decisionVerdict(title || url, text);
  const n = decision ?? await llmVerdict(title || url, text);
  if (n !== null) {
    const label = n >= DEC_THRESHOLD ? "judol" : "clean";
    if (label === "judol") enqueueLearn(url, title, text);
    return {
      label,
      score,
      evidence: {
        keywords: hits,
        llm: decision !== null ? `decision ai is_judol=${n}` : `llm fallback is_judol=${n}`,
        http: status,
        via,
      },
    };
  }
  // model tak aktif/error -> skor keyword saja
  const label: "judol" | "clean" = score >= 8 ? "judol" : "clean";
  if (label === "judol") enqueueLearn(url, title, text); // no-op saat NO_LLM
  const llmNote = PURE_NLP
    ? "disabled:pure-nlp"
    : NO_LLM || NO_DECISION ? "disabled" : "unavailable";
  return {
    label,
    score,
    evidence: { keywords: hits, llm: llmNote, http: status, via },
  };
}

export async function learnedTerms(): Promise<string> {
  const rows = await query<{ term: string }>(
    `SELECT term FROM keywords WHERE origin='learned' ORDER BY weight DESC LIMIT 500`,
  );
  return rows
    .map((r) => r.term)
    .filter(usefulLearned)
    .slice(0, 200)
    .join(", ");
}
export async function learnKeywords(url: string, learned: string[]) {
  for (const k of learned.slice(0, 20)) {
    const term = k.trim().toLowerCase();
    if (!usefulLearned(term) || term.length > 40) continue;
    await run(
      `INSERT INTO keywords (term, weight, origin, learned_from) VALUES ($1, 3, 'learned', $2)
       ON CONFLICT DO NOTHING`,
      [term, url],
    );
  }
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ");
}

export function titleOf(html: string): string {
  const m = html.match(/<title[^>]*>([^<]{0,200})/i);
  return m ? m[1].trim() : "";
}

