# Environment Variables & Third-Party API Key Guide

Copy `.env.example` to `.env` before running the project:

```bash
cp .env.example .env
```

Never commit `.env` or `.api-token` to git (both are listed in `.gitignore`).

---

## 1. Variable Reference

### PostgreSQL Database (Required)
- `POSTGRES_USER` / `POSTGRES_DB`: Database user and name used by `docker-compose.yml` (default: `judol`).
- `POSTGRES_PASSWORD`: **Required.** Docker Compose refuses to start `postgres` without it. Generate one with `openssl rand -hex 24`.
- `DATABASE_URL`: Connection string used by the API (`src/main.mts`), workers (`src/worker-main.mts`), and `scripts/migrate.py`. For multi-server setups, point this to the private/Tailscale IP of the database host instead of `127.0.0.1`.

### Dashboard & API Server
- `API_HOST` / `API_PORT`: Bind address and port for the HTTP API and dashboard UI (default: `127.0.0.1:8787`). Keep `127.0.0.1` unless placed behind a TLS reverse proxy.
- `API_TOKEN`: Bearer/Basic auth token protecting all endpoints except `/healthz`. If omitted, `src/main.mts` generates a random token and saves it to `API_TOKEN_FILE` (`.api-token`, mode `600`).

### Local Services
- `SEARXNG_URL`: Local SearXNG instance URL (default: `http://127.0.0.1:8888`).
- `SEARX_SPACE_URL`: Public SearXNG instance list JSON endpoint (default: `https://searx.space/data/instances.json`).
- `SCRAPLING_URL`: Scrapling sidecar URL(s) for bot/challenge fallback and Bing scraping (default: `http://127.0.0.1:8090`). Supports comma-separated multiple instances (e.g., `http://127.0.0.1:8090,http://127.0.0.1:8091`) with automatic round-robin and failover.
- `MOLI_BIN`: Path/name of the `moli` CLI binary used for DuckDuckGo search via proxy (default: `moli`).
- `ALLOW_PRIVATE_FETCH`: Set to `1` only if you intentionally need to fetch private/loopback IP URLs (SSRF guard is enabled by default).

### Proxy & Pool
- `PROXY_LIST`: Comma- or whitespace-separated proxy URLs (`http://...` or `socks5://...`) used as DuckDuckGo search proxies and initial DB pool seeds.
- `PROXY_POOL_URLS`: Comma-separated URLs returning raw newline-delimited `ip:port` HTTP proxies. Leave empty to disable automatic proxy harvesting.

### Classification & Knowledge Loop
- `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`: OpenAI-compatible chat completions endpoint used for keyword/query mining and fallback classification.
- `DECISION_AI_URL`, `DECISION_AI_API_KEY`, `DECISION_AI_MODEL`: Primary classifier endpoint (`/v1/systemone`).
- `DECISION_JUDOL_THRESHOLD`: Score threshold (`0`–`1`, default `0.5`) above which a page is classified as `judol`.
- `LEARN_BATCH` / `LEARN_FLUSH_MS`: Batch size (`20`) and flush interval (`3000` ms) for the knowledge loop.
- `PURE_NLP`, `NO_LLM`, `NO_DECISION`: Set to `1` to disable both AI paths (`PURE_NLP=1`) or an individual model path.

### Worker & Crawl Tuning
- `WORKERS`: Number of concurrent worker loops per process (default: `8`).
- `FETCH_NOW_MAX`: Max parallel inline fetches for `/search` / `/seed` (default: `4`).
- `MAX_INTERNAL_PER_HOST`: Max internal links queued per host (default: `5`).
- `HOST_MISS_LIMIT`: Clean-page miss threshold before shifting focus away from a host (default: `3`).
- `MAX_ATTEMPTS`: Max retry attempts per URL before marking failed (default: `3`).

### Docker Compose Bindings (Optional)
- `SEARXNG_BIND`, `PG_BIND`, `SCRAPLING_BIND`: Host interface IP bindings in `docker-compose.yml` (default: `127.0.0.1`).
- `PUID`, `PGID`: UID/GID for container file ownership (default: `1000`).

---

## 2. How to Get Third-Party API Keys

> **Important:** Any search API key that is populated (`LEXMOUNT_API_KEY`, `PARALLEL_API_KEY`, `EXA_API_KEY`) activates that paid engine automatically—even when searching without `engine=`. Leave them blank to skip those engines.
>
> All three search APIs support **comma-separated key pools** (e.g., `key1,key2`). On `401`/`403`/`429`/`5xx`, the adapter rotates to the next key; if all keys fail, the engine enters a cooldown.

### Parallel AI (`PARALLEL_API_KEY`)
1. Open the Parallel Platform Dashboard at <https://platform.parallel.ai> and sign in or create an account.
2. Go to **Integrations** or **API Keys** in the dashboard.
3. Click **Generate New Key**, give it a name, and copy it immediately (shown once).
4. Set `PARALLEL_API_KEY=<your-key>` in `.env`.
   - Default endpoint used by `src/search-adapter.ts`: `https://api.parallel.ai/v1/search` (override with `PARALLEL_URL` if needed).

### LexMount (`LEXMOUNT_API_KEY` & `LEXMOUNT_PROJECT_ID`)
1. Sign in to your LexMount account/console at <https://lexmount.com>.
2. Open your account **API Key** settings/console.
3. Create an API key and copy both the **API Key** and its matching **Project ID** (requests require both `X-API-Key` and `X-Project-Id` from the same project).
4. Set both in `.env`:
   - `LEXMOUNT_API_KEY=<key1>,<key2>`
   - `LEXMOUNT_PROJECT_ID=<proj1>` (one ID shared by all keys, or `<proj1>,<proj2>` paired by index with `LEXMOUNT_API_KEY`).
   - Default endpoint: `https://api.lexmount.com/v1/search` (override with `LEXMOUNT_URL` if needed).

### Exa (`EXA_API_KEY`)
1. Sign in or create an account at the Exa Dashboard: <https://dashboard.exa.ai/>.
2. Navigate to **API Keys** (<https://dashboard.exa.ai/api-keys>).
3. Generate or copy an API key.
4. Set `EXA_API_KEY=<your-key>` in `.env`.
   - Default endpoint: `https://api.exa.ai/search` (override with `EXA_URL` if needed).

### OpenAI-Compatible LLM (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`)
You can use any OpenAI-compatible provider:
- **OpenAI**: <https://platform.openai.com/api-keys> (`LLM_BASE_URL=https://api.openai.com/v1`)
- **DeepSeek**: <https://platform.deepseek.com/api_keys> (`LLM_BASE_URL=https://api.deepseek.com/v1`)
- **OpenRouter**: <https://openrouter.ai/keys> (`LLM_BASE_URL=https://openrouter.ai/api/v1`)
- **Self-hosted (Ollama / vLLM / LiteLLM)**: Point `LLM_BASE_URL` to your local or private gateway URL.
