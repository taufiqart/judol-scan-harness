# RUNBOOK — Judol Scan Harness

Scanner rekursif untuk memetakan jaringan situs judol yang diiklankan di halaman novel, anime, film, dan streaming. Klasifikasi berjalan berlapis: **Decision AI → LLM OpenAI-compatible → skor keyword lokal**, ditambah *knowledge loop*. Web fetch memakai Bun `fetch` terlebih dahulu, dan Scrapling hanya dipakai sebagai fallback saat bot/challenge terdeteksi.

```mermaid
flowchart LR
  seed[seed / keyword / LLM query] --> search[search engine]
  search --> db[(Postgres)]
  db --> worker[worker]
  worker --> fetch[fetchPage]
  fetch --> plain[bun fetch]
  plain -->|bot/challenge| scrapling[scrapling sidecar :8090]
  plain -->|html bersih| classify
  scrapling --> classify
  classify --> db
  db --> api[API :8787 / dashboard]
```

## Struktur Proyek

```text
src/
  main.mts           entrypoint API/seed; worker bisa in-process atau terpisah
  worker-main.mts    entrypoint worker-only untuk container/proses terpisah
  search-adapter.ts  semua search engine + dedupe URL + streaming
  fetcher.ts         fetchPage(): bun fetch dulu, scrapling saat bot/challenge
  classifier.ts      keyword score + decision AI + LLM + knowledge loop
  worker.ts          expansion link, label host, dedup
  proxy.ts           seed PROXY_LIST + harvester + health check
  db.ts              Postgres: urls, hosts, edges, keywords, proxies, seed_queries
  dashboard.html     UI di http://localhost:8787/
config/searxng/
  settings.yml.example  template settings SearXNG (lihat config/searxng/README.md)
  settings.yml          settings aktif SearXNG (gitignored)
scripts/
  searx.py           CLI manual: public searx.space + fallback lokal
  migrate.py         migrasi data lama dari SQLite (scan.db) ke Postgres
scrapling-sidecar/   sidecar Python Fetcher + StealthyFetcher, fallback bot
backup/              snapshot DB, arsip SQLite lama, dan prd.md
```

> Repo clone SearXNG dan Firecrawl sudah dihapus. SearXNG berjalan dari image Docker, dan Firecrawl tidak dipakai lagi.

---

## Menjalankan Layanan

### 1. Setup awal

```bash
# salin template konfigurasi SearXNG lalu isi secret_key & proxy (lihat config/searxng/README.md)
cp config/searxng/settings.yml.example config/searxng/settings.yml

# layanan Docker: Postgres + SearXNG + Scrapling
docker compose up -d
```

Jika menjalankan sidecar Scrapling langsung di host (tanpa container `scrapling`):

```bash
python3 scrapling-sidecar/main.py
```

### 2. Seed & Mode Single-Process

```bash
# pertama kali: isi seed
bun run src/main.mts --seed "slot gacor" "komik streaming film gratis"

# mode standar: API + worker dalam satu proses
bun run src/main.mts
```

### 3. Mode API & Worker Terpisah

```bash
# terminal 1: API + seed loop, tanpa worker
bun run src/main.mts --serve

# terminal 2..N: worker saja
WORKERS=8 bun run src/worker-main.mts
```

### 4. API & Worker di Docker (Linux, host network)

```bash
# jalankan API server (--serve) di Docker
docker compose --profile api up -d api

# jalankan worker di Docker (bisa di-scale)
docker compose --profile worker up -d --scale worker=4 worker
# total worker = jumlah container x WORKERS (default 8)

# atau jalankan API + worker sekaligus bersama layanan dasar
docker compose --profile api --profile worker up -d

docker compose logs -f api                                     # lihat log API
docker compose --profile worker up -d --scale worker=0 worker  # hentikan worker
docker compose --profile api stop api                          # hentikan API
docker logs --tail 20 judol-hackathon-worker-1                 # lihat progres worker
```

### 5. Database Postgres & Migrasi

Semua worker/API harus memakai `DATABASE_URL` yang sama. Compose me-mount project ke `/app`; state disimpan di volume Postgres (`judol-pgdata`), bukan file lokal. `POSTGRES_PASSWORD` wajib ada di `.env` (tidak ada password default). Skema dibuat otomatis saat `src/db.ts` pertama di-import.

Migrasi data lama dari `scan.db` (jika diperlukan):

```bash
DATABASE_URL=postgres://judol:<password>@127.0.0.1:5433/judol python3 scripts/migrate.py --fresh
```

---

## Ringkasan Layanan

| Layanan | Perintah Start | Port | Keterangan |
|---|---|---|---|
| Harness API | `bun run src/main.mts --serve` | `8787` | API/seed tanpa worker (juga tersedia profile Docker `api`) |
| Worker | `WORKERS=8 bun run src/worker-main.mts` | `-` | Proses antrean `pending` |
| Worker Docker | `docker compose --profile worker up -d --scale worker=N worker` | `-` | Worker terpisah dalam container |
| Postgres | `docker compose up -d postgres` | `5433` | Shared state untuk semua worker/API |
| SearXNG | `docker compose up -d searxng` | `8888` | Search lokal utama/cadangan |
| Scrapling sidecar | `docker compose up -d scrapling` atau `python3 scrapling-sidecar/main.py` | `8090` | Fallback bot/challenge & search Bing |

> Bun `fetch` tidak membutuhkan sidecar. Sidecar hanya dipakai saat status `403`/`429`/`503`, network error, atau HTML mengandung marker challenge.

---

## Topologi Multi-Server

Database/API dan worker boleh berada di host berbeda. Semua worker memakai satu `DATABASE_URL`; klaim URL memakai `FOR UPDATE SKIP LOCKED` + advisory lock per host, sehingga worker di beberapa server aman berjalan bersamaan.

### Server Database + Dashboard

```bash
# Postgres hanya di interface privat (contoh Tailscale/LAN), bukan internet
PG_BIND=10.0.0.10 docker compose up -d postgres

# API/dashboard; pastikan SEARXNG_URL / SCRAPLING_URL / PROXY_LIST reachable dari host ini
DATABASE_URL='postgres://judol:<password>@10.0.0.10:5433/judol' \
  API_HOST=127.0.0.1 API_PORT=8787 bun run src/main.mts --serve
```

Akses dashboard dari komputer lain lewat SSH tunnel:

```bash
ssh -L 8787:127.0.0.1:8787 user@db-server
# buka http://127.0.0.1:8787/ ; Basic/Bearer token dari .api-token
```

> Jangan set `API_HOST=0.0.0.0` tanpa reverse proxy TLS dan firewall. Jangan buka port `5433` ke internet; izinkan hanya IP worker (atau pakai Tailscale/WireGuard).

### Server Worker

Salin repo + `.env` ke setiap host worker. `.env` worker harus berisi `DATABASE_URL` yang mengarah ke server database (bukan `127.0.0.1`), dan `WORKERS` menentukan jumlah worker di host tersebut. Compose worker memakai `env_file: .env`, sehingga `PROXY_LIST`, LLM, dan variabel lain ikut termuat.

```bash
WORKERS=8 \
  DATABASE_URL='postgres://judol:<password>@10.0.0.10:5433/judol' \
  SEARXNG_URL=http://127.0.0.1:8888 \
  SCRAPLING_URL=http://127.0.0.1:8090 \
  bun run src/worker-main.mts
```

Atau lewat Docker:

```bash
docker compose --profile worker up -d worker
```

- Setiap host worker sebaiknya menjalankan SearXNG dan Scrapling lokal (`docker compose up -d searxng scrapling` atau `python3 scrapling-sidecar/main.py`).
- Jika memakai layanan search/fetch terpusat, set `SEARXNG_URL`/`SCRAPLING_URL` ke endpoint privat yang reachable (jangan ekspos ke publik). Untuk sidecar terpusat, bind ke interface privat: `SCRAPLING_HOST=10.0.0.10 python3 scrapling-sidecar/main.py`.
- `PROXY_LIST` juga harus reachable dari setiap worker.
- Jumlah worker total = penjumlahan `WORKERS` di semua host. Pantau `pending` dan `/healthz`; tidak ada koordinator pusat selain Postgres.
- Pastikan **NTP aktif** di semua host karena lease `in_progress` memakai waktu DB untuk recovery.

---

## Backup & Restore Postgres

Backup dan restore memakai custom dump ke `./backup` dan hanya berjalan lewat perintah manual (memakai profile Compose sendiri sehingga tidak ikut menyala saat `docker compose up -d`).

```bash
# backup
docker compose --profile backup run --rm backup

# restore ke DB `judol` (MENIMPA objek yang ada; hentikan worker/API dulu)
BACKUP_FILE=judol-YYYYmmdd-HHMMSS.dump docker compose --profile restore run --rm restore
```

Restore memakai `--clean --if-exists`, sehingga objek di database target ditimpa. Database target harus sudah ada (volume baru otomatis membuat `judol`).

Uji restore tanpa menyentuh produksi:

```bash
psql "$DATABASE_URL" -c 'CREATE DATABASE judol_restoretest'
POSTGRES_DB=judol_restoretest BACKUP_FILE=judol-YYYYmmdd-HHMMSS.dump \
  docker compose --profile restore run --rm restore
```

---

## API

Semua endpoint selain `/healthz` memerlukan **Basic/Bearer token** dari `API_TOKEN` atau file `.api-token` (dibuat otomatis dengan mode `600`, jangan di-commit).

| Endpoint | Method | Keterangan |
|---|---|---|
| `/` | `GET` | Dashboard UI |
| `/healthz` | `GET` | Health check (tanpa auth) |
| `/stats` | `GET` | Statistik scan & antrean |
| `/search?q=&engine=&limit=` | `GET` | Jalankan pencarian |
| `/seed` | `POST` | Tambah seed query (`{"query":"...","limit":10}`) |
| `/urls?label=&judol=1\|0&q=&limit=` | `GET` | Daftar URL, mendukung cari `q=` di URL/title (limit default `200`, maks `1000`) |
| `/urls/retry-waf` | `POST` | Masukkan ulang semua URL `waf_blocked` ke antrean `pending` |
| `/urls/retry-clean` | `POST` | Masukkan ulang URL `clean` yang cocok `pattern` regex (`{"pattern":"slot\|gacor"}`) |
| `/export.csv` | `GET` | Ekspor CSV dengan filter sama (`limit` default `50.000`, maks `500.000`) |
| `/hosts` | `GET` | Daftar host |
| `/edges` | `GET` | Relasi link antar URL/host |
| `/keywords` | `GET` / `POST` / `DELETE` | Kelola keyword |
| `/seed_queries` | `GET` | Daftar seed query |
| `/proxies` | `GET` | Daftar proxy |
| `/ignore_rules` | `GET` / `POST` / `DELETE` | Kelola regex ignore domain/URL sebelum masuk antrean |

Contoh penggunaan:

```bash
TOKEN=$(cat .api-token)
curl -H "Authorization: Bearer $TOKEN" localhost:8787/stats
curl -X POST -H "Authorization: Bearer $TOKEN" localhost:8787/seed -d '{"query":"komik web novel streaming","limit":10}'
curl -H "Authorization: Bearer $TOKEN" 'localhost:8787/search?q=slot%20gacor&engine=public-searx'
curl -H "Authorization: Bearer $TOKEN" 'localhost:8787/urls?judol=1&limit=20'
curl -H "Authorization: Bearer $TOKEN" -OJ 'localhost:8787/export.csv?judol=1'
```

---

## Environment

Semua konfigurasi diatur lewat `.env` (jangan commit file ini karena berisi kunci API plaintext). Flag CLI yang sama menimpa nilai environment variable.

| Grup | Key | Catatan |
|---|---|---|
| Proxy | `PROXY_LIST`, `PROXY_POOL_URLS` | Seed + sumber pool |
| Model | `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | OpenAI-compatible, default model `deepseek` |
| Decision AI | `DECISION_AI_URL`, `DECISION_AI_API_KEY`, `DECISION_AI_MODEL`, `DECISION_JUDOL_THRESHOLD` | `/v1/systemone`, model `oc/jev-1.13-free`, threshold `0.5` |
| Learning | `LEARN_BATCH`, `LEARN_FLUSH_MS` | `20` halaman/request, tunggu `3000` ms |
| Search lokal | `SEARXNG_URL`, `SEARX_SPACE_URL` | Endpoint internal |
| Fetch | `SCRAPLING_URL`, `ALLOW_PRIVATE_FETCH` | Fallback bot; guard SSRF aktif kecuali `ALLOW_PRIVATE_FETCH=1` |
| DDG | `MOLI_BIN` | CLI moli + proxy; bukan jalur webfetch |
| Search API | `LEXMOUNT_*`, `PARALLEL_API_KEY`, `EXA_API_KEY` + override `*_URL` | Key kosong = engine dilewati; ketiganya mendukung `key1,key2` |
| Runtime | `DATABASE_URL`, `POSTGRES_PASSWORD`, `WORKERS`, `FETCH_NOW_MAX`, `MAX_ATTEMPTS` | Password DB wajib; default `8` worker |
| API | `API_HOST`, `API_PORT`, `API_TOKEN`, `API_TOKEN_FILE` | Default `127.0.0.1:8787`; token auth |

---

## Engine & Aplikasi Eksternal

| Komponen | Dipakai untuk | Akses | Opsional / Cara Matikan |
|---|---|---|---|
| Bun | Runtime harness, API, worker, Postgres client | Lokal | Wajib |
| Python 3 | `scripts/searx.py`, sidecar Scrapling, `scripts/migrate.py` | Lokal | Wajib untuk fallback fetch / skrip utilitas |
| Docker | Postgres, SearXNG, Scrapling, worker | Lokal | Wajib jika layanan container dipakai |
| `searx.space` | Daftar 91 instance via `data/instances.json` | `https://searx.space/` | Pakai `engine=` selain `public-searx` |
| Public SearXNG | Scrape `article.result`, 429/0 → instance lain | 91 URL publik | Pilih lewat `engine=` |
| SearXNG lokal | JSON API, cadangan | `localhost:8888` | Stop container `searxng` |
| Scrapling search | Scrape hasil Bing via sidecar | `bing.com/search` | Matikan lewat `engine=` lain |
| DuckDuckGo | Search via moli + proxy | `duckduckgo.com` | Jangan pilih `engine=ddg` |
| Scrapling fetch | `Fetcher(impersonate=chrome)` + `StealthyFetcher`/Camoufox | Sidecar `:8090` | Fallback bot; search Bing ikut mati |
| GitHub raw proxy lists | Seed pool TheSpeedX + monosans | URL raw | Kosongkan `PROXY_POOL_URLS` |
| LLM OpenAI-compatible | Mining keyword + search query, verdict fallback | `LLM_BASE_URL` | `NO_LLM=1` / kosongkan `LLM_*` |
| Decision AI | Verdict per URL via `/v1/systemone` | `DECISION_AI_URL` | `NO_DECISION=1` / kosongkan `DECISION_*` |
| LexMount | Search API berbayar | `api.lexmount.com` | Kosongkan `LEXMOUNT_*`; pool key + project |
| Parallel AI | Search API berbayar | `api.parallel.ai` | Kosongkan `PARALLEL_API_KEY`; pool `key1,key2` |
| Exa | Search API berbayar | `api.exa.ai` | Kosongkan `EXA_API_KEY`; pool `key1,key2` |

> `LEXMOUNT_API_KEY`, `PARALLEL_API_KEY`, dan `EXA_API_KEY` menerima beberapa key dipisah koma (`key1,key2`). Untuk LexMount, `LEXMOUNT_PROJECT_ID` boleh satu nilai (dipakai semua key) atau `proj1,proj2` yang dipasangkan per indeks. Tiap panggilan mencoba key berikutnya; key yang gagal (`401`/`403`/`429`/`5xx`) dilewati sampai ada yang berhasil. Jika semua key gagal, engine masuk cooldown.
>
> Container lain di host — atlas, Prometheus/Grafana, erolinks, itsaplan, Tor, CheckMK — tidak dipanggil harness.

---

## Alur Kerja Internal

### Pencarian

- Tanpa `engine=`, semua engine aktif jalan paralel dan hasil di-dedupe per URL.
- `public-searx` diprioritaskan: hasil engine lain ditahan sampai public selesai.
- Engine tersedia: `public-searx`, `searxng`, `scrapling`, `ddg`, `lexmount`, `parallel`, `exa`. Alias: `bing` → `scrapling`, `duckduckgo` → `ddg`.
- Public instance diambil otomatis; respons `429`, halaman challenge, atau `0` `article.result` dilewati ke instance berikutnya. Cache daftar 1 jam.
- DDG diblokir level transport di Indonesia; butuh proxy yang benar-benar hidup. Empat proxy di `.env` saat ini tidak terjangkau, sehingga `ddg` mengembalikan `0`.
- `engine=scrapling` mem-scrape Bing lewat sidecar; hasil hanya URL (`title` dan `content` kosong).
- Key search API yang terisi berarti engine aktif dan bisa menagih, termasuk saat pencarian tanpa `engine=`.

### Webfetch

`fetchPage()` di `src/fetcher.ts` memiliki dua tier:

1. **`bunFetch(url)`**: GET dengan header `UA`, mengikuti redirect, timeout `20` detik. Status `200` dan HTML tanpa marker bot langsung dipakai (`via="plain"`).
2. **`scraplingFetch(url)`**: POST ke `${SCRAPLING_URL}/fetch`, timeout `60` detik. Dipakai saat status `403`/`429`/`503`, network error, atau HTML mengandung `captcha` / `cf-challenge` / `anubis` / `within.website` (`via="scrapling"`).

Sidecar `scrapling-sidecar/main.py`:

1. `Fetcher.get(url, timeout=20, impersonate="chrome")`; sukses jika status `200` dan body tidak kosong.
2. Jika gagal, `StealthyFetcher.fetch(url, headless=True, network_idle=True, timeout=60_000)` untuk halaman challenge/WAF.
3. Body bytes di-decode UTF-8; respons balik `{html, final_url, status}`.

> Harness tidak mengirim proxy ke sidecar. Jika kedua tier gagal, respons terakhir tetap dikembalikan agar worker mencatat `status` dan `evidence.via`.

### Klasifikasi

1. **`decisionVerdict()`**: title + 3000 karakter konten → `/v1/systemone`, skor `is_judol` `0..1`; threshold default `0.5`.
2. **`llmVerdict()`**: fallback jika Decision AI error/limit.
3. **`keywordScore()`**: fallback terakhir; `score >= 8` → `judol`.
4. **Knowledge loop**: hanya halaman `judol`, batch `20`, minimal `LEARN_FLUSH_MS`, menghasilkan keyword + `search_queries`. Keyword `learned` tidak menaikkan skor label, hanya referensi mining.
5. `PURE_NLP=1` mematikan Decision AI, LLM, dan knowledge loop sekaligus.
6. `NO_DECISION=1` atau `NO_LLM=1` memotong salah satu jalur model.

### Proxy

- `PROXY_LIST` dipakai untuk DDG via moli dan sebagai seed pool.
- Jika `PROXY_POOL_URLS` diisi, `src/proxy.ts` mengambil daftar dari GitHub raw, menulis ke DB, lalu health-check tiap siklus.
- Webfetch tidak memakai proxy DB. `reportProxy()` dipakai `src/proxy.ts` untuk health-check, bukan worker.
- SearXNG lokal tidak memakai proxy global.

---

## Riwayat Operasional

- **2026-11-28**: 861 URL `uptodown` tanpa sinyal judol direlabel `clean`; host generik `uptodown.com` clean, subdomain app judol tetap judol. Backup: `backup/20261128-064450-relabel-uptodown/`.
- **2026-11-29**: 18.167 keyword `learned` generik dihapus dari 57.869; seed 26 dan manual 6 tidak berubah. Backup: `backup/20261129-232107-keyword-clean/`.
- **2026-11-30**: `public-searx` menyasar 91 instance dan balik 46 hasil untuk `slot gacor hari ini`. DDG tetap 0 karena proxy `.env` mati. Bing pulih via Scrapling. Repo clone SearXNG/Firecrawl dihapus; compose terpusat.
- **2026-11-30**: Firecrawl dihapus dari compose, search engine, dan kode fetch. Webfetch hanya Scrapling; browser bridge dan binary Obscura dihapus.
- **2026-11-30**: Webfetch jadi dua tier: Bun fetch dulu, Scrapling hanya saat bot/challenge atau network error terdeteksi.
- **2026-11-30**: Worker dipisah ke `src/worker-main.mts`; `--serve` menjalankan API tanpa worker. Compose menambah service `worker` yang bisa di-scale.
- **2026-11-30**: SQLite 2.047.423 URL dimigrasi ke Postgres 16 (volume `judol-pgdata`, port `5433`). Uji beban 3 container × 8 worker: 24 worker, 36 job/detik, 0 deadlock, 0 lock wait, maksimal 1 `in_progress` per host.

---

## Risiko & Catatan Keamanan

- Bun fetch bisa terkena rate limit; fallback Scrapling menambah latency dan beban.
- Kunci API di `.env` dan `.api-token` plaintext; jangan commit (lihat `.gitignore`).
- API hanya bind loopback dan wajib token; jangan set `API_HOST=0.0.0.0` tanpa reverse proxy TLS.
- Instance publik bisa rate-limit/captcha; request lambat dipotong `8` detik.
- DDG tidak bisa diakses langsung dari Indonesia tanpa proxy sehat.
- Banyak worker berbagi satu Postgres; pakai `SKIP LOCKED` + advisory lock per host. Pantau `pg_stat_activity` dan naikkan `max_connections` bila worker puluhan.
