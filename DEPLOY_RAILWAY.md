# Deploying MARQ on Railway

The Lovable build (Cloudflare Workers) is unchanged. Railway builds the same code as a
Node server through `Dockerfile`, selected by `railway.json`.

## What the repository provides

| File | Purpose |
| --- | --- |
| `railway.json` | Dockerfile build, healthcheck on `/healthz`, restart on failure |
| `Dockerfile` | `npm ci`, `npm run build` with `NITRO_PRESET=node-server`, runs `node .output/server/index.mjs` |
| `vite.config.ts` | Uses `NITRO_PRESET` when it is set; without it the build is as before |
| `src/routes/healthz.ts` | Liveness check that does not touch the database |
| `scripts/railway/repoint-cron.sql` | Moves Supabase pg_cron jobs from `e-marq.lovable.app` to the Railway address |

The server listens on Railway's `PORT`. The database stays on Supabase: Railway needs no
Postgres or Redis service.

## Steps

1. In Railway: New Project → Deploy from GitHub repo → `smith77788/e-marq`, branch `main`.
2. Settings → Networking → Generate Domain (or add your own domain).
3. Variables: copy the values from Lovable (Project → Settings → Secrets) and `.env.example`.
   Required:
   - `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   - `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` (baked into the browser bundle at build time)
   - `PUBLIC_APP_URL`, `APP_BASE_URL`, `SITE_URL`, `VITE_PUBLIC_APP_URL`: the Railway domain, `https://…`
   - `CRON_SECRET` (the same value as `marq_cron_secret` in Supabase Vault)
   - `ANTHROPIC_API_KEY` and/or `OPENAI_API_KEY`
   Optional, by feature: `RESEND_*`, `TELEGRAM_*`, `TG_*`, `NOVA_POSHTA_API_KEY`, `REDDIT_*`,
   `LOVABLE_API_KEY` (Telegram and Resend go through Lovable's connector gateway), payment keys.
4. Deploy and open `https://<domain>/healthz`: it answers `{"status":"ok"}`.
5. Supabase → Authentication → URL Configuration: add the Railway domain to Site URL / Redirect URLs.
6. Move the cron jobs: run `scripts/railway/repoint-cron.sql` once as a dry run, then with `-v apply=1`.
   Until then pg_cron keeps calling the Lovable deploy.
7. Webhooks registered at outside services (DNTrade, Telegram, Resend, payment providers) still
   point at `e-marq.lovable.app`; change them in each service when you switch over.

## Local check

```
NITRO_PRESET=node-server npm run build
PORT=3000 npm start
```
