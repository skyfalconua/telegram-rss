# Telegram → RSS · Cloudflare Worker

Turns public Telegram channels into **RSS 2.0** or **Atom 1.0** feeds stored in **Cloudflare D1**. Channels are scraped from `t.me/s/<name>` via `HTMLRewriter`.

Once deployed, open **`https://telegram-rss.<account>.workers.dev/`** for the API docs and built-in interactive controls (health check, `/feeds`, RSS/Atom fetches by channel or token, and backfills). The page sends `API_KEY` via `Authorization: Bearer` and can optionally save or remove it in `localStorage`.

![Help page with API key field and endpoints table](screenshot.jpg)

## Quick start

```bash
# 1. Create the D1 database and note its database_id
npx wrangler d1 create telegram-rss

# 2. Save the id locally (gitignored)
cp .env.template .env   # then set D1_DATABASE_ID=<paste id>
chmod +x deploy.sh

# 3. Apply the schema
./deploy.sh d1 execute telegram-rss --remote --file=src/schema.sql

# 4. Set the API key secret
./deploy.sh secret put API_KEY

# 5. Deploy
./deploy.sh deploy
```

Always run Wrangler through `./deploy.sh` — it renders the git-ignored `wrangler.toml` from `wrangler.template.toml` and `.env`.

### Getting `D1_DATABASE_ID`

- **New database:** run `npx wrangler d1 create telegram-rss` and copy the `database_id` UUID from the output.
- **Existing database (CLI):** run `npx wrangler d1 list` (or `npx wrangler d1 info telegram-rss`).
- **Existing database (Dashboard):** open [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Storage & databases** → **D1 SQL database** → select `telegram-rss` and copy the **Database ID**.

See the [Cloudflare D1 Get Started guide](https://developers.cloudflare.com/d1/get-started/) and [D1 Wrangler commands](https://developers.cloudflare.com/d1/wrangler-commands/) for details.

### Secrets

| Secret | Required | Notes |
| --- | --- | --- |
| `API_KEY` | yes | `openssl rand -hex 32`. Unlocks admin and feed-by-name routes. |

## Configuration

`[vars]` in [wrangler.template.toml](wrangler.template.toml):

| Variable | Default | Meaning |
| --- | --- | --- |
| `FEED_DAYS` | `180` | Retention window and default feed window (raise for quiet channels or longer backfills) |
| `MAX_POSTS` | `300000` | Max posts kept per channel |
| `CACHE_TTL` | `300` | Edge cache lifetime and minimum scrape interval (seconds) |

A daily cron (`17 3 * * *` UTC) deletes posts older than `FEED_DAYS` and trims each channel to `MAX_POSTS`. Channel rows are kept so per-channel feed tokens (`channels.feed_token`) stay stable.
