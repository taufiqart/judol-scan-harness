#!/usr/bin/env python3
"""Copy scan.db (SQLite) into Postgres via CSV + psql COPY.
Run after the schema exists (bun import src/db.ts). --fresh drops public schema first.
Usage: DATABASE_URL=... python3 migrate.py [--fresh]"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile

SQLITE = os.environ.get("DB_PATH", "scan.db")
PG = os.environ.get("DATABASE_URL")
if not PG:
    raise SystemExit("DATABASE_URL wajib diisi")
# Postgres column order per table; only columns present in both schemas.
TABLES = {
    "urls": "id,url,norm_url,discovered_from,source,status,label,score,evidence,title,content_len,depth,fetched_at,created_at,host,priority,content_hash,claimed_at,kind,skip_reason,attempts",
    "hosts": "host,verdict,status,miss_count,internal_queued,first_seen_via,first_seen_at,verdict_at",
    "keywords": "id,term,weight,origin,learned_from,created_at",
    "seed_queries": "id,query,origin_url,used,created_at",
    "edges": "id,from_host,to_host,type,via_url",
    "evidence_links": "id,url,type,found_on_host",
    "proxies": "id,url,latency_ms,fail_count,alive,origin,last_checked",
    "engine_health": "engine,until_ms,reason",
}
SERIAL = ["urls", "keywords", "seed_queries", "edges", "evidence_links", "proxies"]


def psql(sql: str) -> None:
    subprocess.run(["psql", PG, "-v", "ON_ERROR_STOP=1", "-c", sql], check=True)


def main() -> None:
    if "--fresh" in sys.argv:
        psql("DROP SCHEMA public CASCADE; CREATE SCHEMA public")
        subprocess.run(["bun", "-e", 'import "./src/db.ts"'], check=True)
    with tempfile.TemporaryDirectory(prefix="judol-csv-") as tmp:
        for table, cols in TABLES.items():
            path = os.path.join(tmp, f"{table}.csv")
            print(f"[migrate] {table}")
            with open(path, "w", newline="") as f:
                subprocess.run(
                    ["sqlite3", "-readonly", "-cmd", ".mode csv", "-cmd", ".headers on",
                     "-cmd", ".nullvalue \\N", SQLITE, f"SELECT {cols} FROM {table}"],
                    stdout=f, check=True,
                )
            psql(f"\\copy {table} ({cols}) FROM '{path}' WITH (FORMAT csv, HEADER true, NULL '\\N')")
    for table in SERIAL:
        psql(
            "SELECT setval(pg_get_serial_sequence('{}', 'id'), "
            "COALESCE((SELECT MAX(id) FROM {}), 1), EXISTS (SELECT 1 FROM {}))"
            .format(table, table, table)
        )
    psql(
        "UPDATE urls SET fetched_at=FLOOR(fetched_at/1000) WHERE fetched_at > 100000000000;"
        "UPDATE urls SET created_at=FLOOR(created_at/1000) WHERE created_at > 100000000000;"
        "UPDATE urls SET claimed_at=FLOOR(claimed_at/1000) WHERE claimed_at > 100000000000;"
        "UPDATE hosts SET first_seen_at=FLOOR(first_seen_at/1000) WHERE first_seen_at > 100000000000;"
        "UPDATE hosts SET verdict_at=FLOOR(verdict_at/1000) WHERE verdict_at > 100000000000;"
        "UPDATE keywords SET created_at=FLOOR(created_at/1000) WHERE created_at > 100000000000;"
        "UPDATE seed_queries SET created_at=FLOOR(created_at/1000) WHERE created_at > 100000000000;"
        "UPDATE proxies SET last_checked=FLOOR(last_checked/1000) WHERE last_checked > 100000000000;"
    )
    print("[migrate] done")


if __name__ == "__main__":
    main()
