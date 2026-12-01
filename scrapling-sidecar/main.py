#!/usr/bin/env python3
"""Sole web fetcher for the harness: POST /fetch {url} -> {html, final_url, status, content_type}.

Fetcher (impersonate chrome) first, StealthyFetcher/Camoufox for challenge pages.
Runs on :8090.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os

from scrapling.fetchers import Fetcher, StealthyFetcher



def content_type_of(r) -> str:
    headers = getattr(r, "headers", None)
    if not headers:
        return ""
    try:
        value = headers.get("content-type") or headers.get("Content-Type")
        return str(value) if value else ""
    except Exception:
        return ""

def do_fetch(url: str, proxy: str | None = None) -> dict:
    # 1) plain httpx fetch (impersonate chrome, optional proxy)
    try:
        r = Fetcher.get(url, timeout=20, impersonate="chrome", proxy=proxy) if proxy else Fetcher.get(url, timeout=20, impersonate="chrome")
        if r.status == 200 and r.body:
            body = r.body
            if isinstance(body, bytes):
                body = body.decode("utf-8", "replace")
            return {"status": 200, "final_url": str(r.url), "html": body, "content_type": content_type_of(r)}
    except Exception:
        pass
    # 2) stealth fetch (camoufox) for WAF/challenge pages
    try:
        r = StealthyFetcher.fetch(url, headless=True, network_idle=True, timeout=60_000)
        body = r.body
        if isinstance(body, bytes):
            body = body.decode("utf-8", "replace")
        return {
            "status": r.status,
            "final_url": str(r.url),
            "html": body,
            "content_type": content_type_of(r),
        }
    except Exception as e:
        return {"status": 0, "final_url": url, "html": "", "content_type": "", "error": str(e)}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def do_POST(self):
        if self.path != "/fetch":
            self.send_error(404)
            return
        n = int(self.headers.get("content-length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        url = body.get("url")
        if not url:
            self.send_response(400)
            self.end_headers()
            return
        out = do_fetch(url, body.get("proxy"))
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/healthz":
            data = b"ok"
            self.send_response(200)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            self.send_error(404)


if __name__ == "__main__":
    host = os.getenv("SCRAPLING_HOST", "127.0.0.1")
    port = int(os.getenv("SCRAPLING_PORT", "8090"))
    ThreadingHTTPServer((host, port), Handler).serve_forever()
