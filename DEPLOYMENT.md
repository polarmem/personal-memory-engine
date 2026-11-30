# Deployment & Operations Guide (DEPLOYMENT.md)

## 1. Prerequisites & Cloudflare Free Tier Verification

PME is engineered to run completely within the **Cloudflare Free Tier** without requiring any paid subscription:

- **Cloudflare Workers Free**: 100,000 requests/day, 10 ms CPU/invocation
- **Cloudflare D1 Free**: 5 GB storage, 5M row reads/day, 100k row writes/day
- **Cloudflare Vectorize Free**: 5M stored dims/month, 30M queried dims/month (automatic D1 cosine fallback if Vectorize is omitted)
- **Cloudflare Cron Triggers Free**: 1 daily trigger (`0 19 * * *` UTC) out of 3 allowed
- **Cloudflare R2 (Optional)**: Disabled by default so no payment method is required; export/restore operates natively via authenticated HTTP JSON snapshots
- **Frontend Hosting**: Served directly via Cloudflare Workers Static Assets (`[assets]` in `wrangler.toml`) or Cloudflare Pages (Free: unlimited bandwidth, 500 builds/month)

> **Policy Gate**: Never upgrade to a paid plan or deploy to a live Cloudflare account without explicit user authorization.

---

## 2. Local Development Workflow

```bash
# 1. Install dependencies (Node >= 20.0.0)
npm install

# 2. Apply local D1 database migrations
npm run db:migrate:local

# 3. Start Worker API + MCP Server (http://127.0.0.1:8787)
npm run dev:worker

# 4. Start Vue 3 Frontend (http://127.0.0.1:5173, proxied to Worker)
npm run dev:web
```

### Local Secrets (`.dev.vars` — gitignored)

Create `packages/worker/.dev.vars`:

```dotenv
PME_ENCRYPTION_KEY=<64-hex-char-random-256-bit-key>
PME_TOKEN_SECRET=<64-hex-char-random-hmac-secret>
PME_ALLOW_REGISTRATION=true
PME_ALLOWED_ORIGINS=http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:8787
```

Commercial LLM API keys (OpenAI, Gemini, Anthropic, DeepSeek) are configured securely inside the PME UI (**Model Gateway & Vault**) and stored AES-256-GCM encrypted in D1, or optionally supplied via `.dev.vars` for local testing.

---

## 3. Automated Testing & Evaluation Commands

```bash
npm run typecheck    # Strict TypeScript checks across shared, worker, web
npm test             # Unit + integration + security + MCP test suites
npm run eval         # Repeatable synthetic memory benchmark (Recall@K, Precision@K, latency, cost)
npm run build        # Production build of shared, worker bundle, and Vue 3 SPA
```

---

## 4. Production Deployment to Cloudflare (After User Approval)

1. Authenticate Wrangler (interactive user step):
   ```bash
   npx wrangler login
   ```
2. Create D1 database and update `database_id` in `packages/worker/wrangler.toml`:
   ```bash
   npx wrangler d1 create pme-prod
   ```
3. (Optional) Create Vectorize index (matches chosen embedding dimensions, e.g., `1024` for `@cf/baai/bge-m3` or `1536` for OpenAI `text-embedding-3-small`):
   ```bash
   npx wrangler vectorize create pme-memories --dimensions=1024 --metric=cosine
   ```
4. Apply remote D1 migrations:
   ```bash
   npx wrangler d1 migrations apply pme-prod --remote
   ```
5. Provision mandatory Worker secrets:
   ```bash
   npx wrangler secret put PME_ENCRYPTION_KEY
   npx wrangler secret put PME_TOKEN_SECRET
   ```
6. Build frontend static assets and deploy Worker:
   ```bash
   npm run build
   npx wrangler deploy --config packages/worker/wrangler.toml
   ```
7. Post-deployment smoke test:
   - `GET /api/v1/health` returns `200 OK` with schema version and subsystem status.
   - `GET /api/v1/memories` without credentials returns `401 Unauthorized`.
   - Authenticate, set `PME_ALLOW_REGISTRATION=false` after owner onboarding, verify chat + memory extraction + MCP `/mcp` tool discovery.
