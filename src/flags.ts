// Mode tanpa model: skor keyword/NLP lokal saja.
const argv = process.argv.slice(2);
export const PURE_NLP = process.env.PURE_NLP === "1" || argv.includes("--pure-nlp");
export const NO_LLM = PURE_NLP || process.env.NO_LLM === "1" || argv.includes("--no-llm");
export const NO_DECISION = PURE_NLP || process.env.NO_DECISION === "1" || argv.includes("--no-decision");
