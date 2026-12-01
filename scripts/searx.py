#!/usr/bin/env python3
"""Search via every public SearXNG instance listed on searx.space.

The instance list is fetched automatically from SEARX_SPACE_URL; HTML search
works where format=json is blocked. Local Docker SearXNG is a fallback.
"""
from __future__ import annotations

import concurrent.futures
import json
import os
import pathlib
import time

import requests
from bs4 import BeautifulSoup

CACHE = pathlib.Path("/tmp/searx_instances.json")
CACHE_TTL = 3600  # seconds
# SearXNG limiter flags requests lacking browser headers; replicate Firefox.
UA = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "id,en-US;q=0.7,en;q=0.3",
    "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none", "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
}
TIMEOUT = 10

LOCAL_URL = os.getenv("SEARXNG_URL", "http://localhost:8888")
SEARX_SPACE_URL = os.getenv("SEARX_SPACE_URL", "https://searx.space/").rstrip("/")
PUBLIC_PARAMS = {
    "categories": "", "language": "all", "time_range": "",
    "safesearch": "0", "theme": "simple",
}


def _fetch_instances() -> list[str]:
    """Return every instance URL from searx.space, no uptime/network filter."""
    now = time.time()
    if CACHE.exists() and now - CACHE.stat().st_mtime < CACHE_TTL:
        data = json.loads(CACHE.read_text())
    else:
        r = requests.get(f"{SEARX_SPACE_URL}/data/instances.json",
                         headers=UA, timeout=TIMEOUT)
        r.raise_for_status()
        data = r.json()
        CACHE.write_text(json.dumps(data))
    return list(dict.fromkeys(
        u.rstrip("/") for u in data["instances"] if u.startswith("http")
    ))


def _parse_html(html: str) -> list[dict]:
    """Parse SearXNG result cards (format=json often disabled on public hosts)."""
    soup = BeautifulSoup(html, "html.parser")
    results = []
    for art in soup.select("article.result"):
        a = art.select_one("h3 > a, a.url_wrapper > a") or art.select_one("a[href]")
        if not a or not a.get("href"):
            continue
        p = art.select_one("p.content, p")
        results.append({
            "url": a["href"],
            "title": a.get_text(strip=True),
            "content": p.get_text(strip=True) if p else "",
        })
    return results


def search(query: str, limit: int = 5, categories: str = "general",
           max_instances: int | None = None) -> list[dict]:
    """Search `query`; all searx.space HTML instances first, local JSON last."""
    urls = _fetch_instances()
    if max_instances is not None:
        urls = urls[:max_instances]
    candidates = ([{"url": u, "html_only": True} for u in urls]
                  + [{"url": LOCAL_URL, "html_only": False}])

    def try_instance(inst: dict) -> tuple[dict, list[dict] | None]:
        try:
            if not inst.get("html_only"):
                params = {"q": query, "format": "json", "categories": categories}
                r = requests.get(f"{inst['url']}/search", params=params,
                                 headers=UA, timeout=TIMEOUT)
                if (r.status_code == 200 and
                        r.headers.get("content-type", "").startswith("application/json")):
                    return inst, (r.json().get("results") or [])[:limit]
            r = requests.get(f"{inst['url']}/search",
                             params={"q": query, **PUBLIC_PARAMS},
                             headers=UA, timeout=TIMEOUT)
            if r.status_code == 200:
                results = _parse_html(r.text)[:limit]
                if results:
                    return inst, results
        except requests.RequestException:
            pass
        return inst, None

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(candidates)) as ex:
        for inst, results in ex.map(try_instance, candidates):
            if results is not None:  # first HTTP 200 JSON wins (empty list = valid)
                return results
    return []


if __name__ == "__main__":
    import sys
    query = " ".join(sys.argv[1:]) or "indonesia"
    for i, hit in enumerate(search(query), 1):
        print(f"{i}. {hit['title']}\n   {hit['url']}\n   {hit.get('content','')[:160]}\n")
