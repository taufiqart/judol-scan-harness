# SearXNG Configuration

`config/searxng/settings.yml` is listed in `.gitignore` because it contains environment-specific proxy endpoints and a private `secret_key`. Use `settings.yml.example` as the template when setting up a new environment.

## Quick Setup

```bash
cp config/searxng/settings.yml.example config/searxng/settings.yml
```

Then update the required values below before starting SearXNG with `docker compose up -d`.

## What Must Be Filled or Changed

### 1. `server.secret_key` (Required)

Replace the placeholder in `settings.yml`:

```yaml
server:
  secret_key: "CHANGE_ME_GENERATE_WITH_OPENSSL_RAND_HEX_32"
```

Generate a random 32-byte hex secret:

```bash
openssl rand -hex 32
```

*(Note: This can also be overridden at runtime via the `SEARXNG_SECRET` environment variable.)*

### 2. `engines` → `duckduckgo.proxies` (Environment-Specific)

In `settings.yml.example`, global outgoing proxies are intentionally disabled so that only the DuckDuckGo (`ddg`) engine routes traffic through `proxies:`:

```yaml
  - name: duckduckgo
    engine: duckduckgo
    shortcut: ddg
    proxies:
      http: &ddg_env_proxies
        - http://PROXY_HOST:18001
        - http://PROXY_HOST:18002
        - http://PROXY_HOST:18003
        - http://PROXY_HOST:18004
      https: *ddg_env_proxies
```

- Replace `PROXY_HOST:18001..18004` with your actual HTTP/HTTPS proxy endpoints.
- If you do not use dedicated proxies for DuckDuckGo, remove or comment out the `proxies:` block under `- name: duckduckgo`.

## Pre-Configured Project Settings (Do Not Break)

These settings are already tuned for this project in `settings.yml.example`—only change them if you know what you are doing:

| Section / Key | Default in Example | Purpose |
| --- | --- | --- |
| `search.formats` | `[html, json]` | Enables JSON API responses (`/search?format=json`) required by the scanner and `scripts/searx.py`. |
| `server.port` / `server.bind_address` | `8888` / `127.0.0.1` | Mounted into the SearXNG container (`/etc/searxng/settings.yml:ro`) in `docker-compose.yml` (`SEARXNG_BIND` defaults to `127.0.0.1:8888`). |
| `server.limiter` / `server.public_instance` | `false` / `false` | Disables public rate-limiting for internal/local scanner traffic. |
| `outgoing.request_timeout` | `8.0` | Timeout in seconds for upstream search engine requests. |
| `engines` (`bing`, `duckduckgo`, `google`) | `bing`: enabled (`disabled: false`), `duckduckgo`: enabled, `google`: disabled (`disabled: true`) | Adjust `disabled: true/false` per engine if you want to enable or disable specific search backends. |

## Applying Changes

After editing `config/searxng/settings.yml`, restart the SearXNG container:

```bash
docker compose restart searxng
```
