# Personal Memory Engine (PME) — HWM-L1

A vendor-independent, self-hosted personal long-term memory infrastructure — the first engineered module of **HWM (Hierarchical World Memory)**.

PME continuously accumulates, structures, verifies, and retrieves personal context (preferences, habits, skills, projects, relationships, life experiences, and long-term goals) across AI sessions, devices, and model vendors. Switching between DeepSeek, OpenAI, Google Gemini, Anthropic Claude, Cloudflare Workers AI, or local Ollama never loses your personal memory.

---

## Interface Showcase

> All screenshots below use 100% synthetic demo data.

| Neural Constellation Knowledge Graph & Evidence Timeline | Multi-Model Chat Workbench & Live Retrieval Inspector |
| :---: | :---: |
| ![Knowledge Graph & Temporal Evidence Timeline](./docs/screenshots/knowledge-graph.png) | ![Chat Workbench & Live Retrieval Inspector](./docs/screenshots/chat-workbench.png) |
| **Memory Registry & Provenance Version History** | **Orbital Constellation Sign-In Gate** |
| ![Memory Registry & Provenance](./docs/screenshots/memory-center.png) | ![Orbital Constellation Login](./docs/screenshots/login.png) |

---

## System Architecture Overview

```mermaid
flowchart TB
  subgraph Clients["Clients & External AI Agents"]
    WEB["Vue 3 + TypeScript Workspace\n(9 Views · Desktop/Mobile · Dark/Light)"]
    AGY["Antigravity Plugin\n(PreInvocation Recall + Stop Sync + MCP Bridge)"]
    CDX["GPT Codex CLI / External Agents\n(Streamable HTTP MCP + Lifecycle Hooks)"]
  end

  subgraph Edge["Cloudflare Workers (Free Tier Single-Origin HTTPS)"]
    ASSETS["Workers Static Assets\n(Vue 3 SPA)"]
    HONO["Hono API & Security Layer\n(Default-Deny Auth · PBKDF2 · CSRF/Origin · Rate Limit · Audit)"]
    MCP["Official MCP Server (/mcp)\n(Streamable HTTP 2025-03-26 · 8 Scoped Tools)"]
    GW["Unified Model Gateway\n(OpenAI · Gemini · Anthropic · DeepSeek · Ollama · Workers AI · Mock)"]
    CRON["Cron Trigger (0 19 * * * UTC)\nSleep-Like Consolidation Engine"]
  end

  subgraph MemoryCore["Memory Engine"]
    EP["Episodic Store\n(Immutable SHA-256 Raw Evidence)"]
    SEM["Semantic Registry\n(8 Categories · Versioned · Epistemic vs Review Status)"]
    GRAPH["Relational Memory Graph\n(Entities · Edges · Bounded 1–2 Hop Expansion)"]
    RET["Hybrid Retrieval Engine\n(Vector + CJK FTS5/BM25 + Recency + Importance + Confidence + Graph + Token Budget)"]
  end

  subgraph Storage["Cloudflare Data & AI Bindings (Free Tier)"]
    D1["Cloudflare D1 (SQLite STRICT · 25 Tables)\nMemories · FTS5 · Float32 Vectors · Graph · Audit · Spend Ledger"]
    VEC["Cloudflare Vectorize (Optional)\nAutomatic D1 Cosine Fallback + Outbox"]
    WAI["Cloudflare Workers AI\n@cf/baai/bge-m3 (1024d) · Llama / Qwen / Gemma"]
  end

  WEB -->|HTTPS Cookie + CSRF| HONO
  WEB --> ASSETS
  AGY -->|Bearer PAT| HONO
  AGY -->|Stdio <-> HTTPS /mcp| MCP
  CDX -->|Bearer PAT /mcp + REST| MCP
  CDX -->|Bearer PAT| HONO

  HONO --> EP & SEM & GRAPH & RET & GW
  MCP --> EP & SEM & GRAPH & RET
  CRON --> EP & SEM & GRAPH
  RET --> D1 & VEC
  EP & SEM & GRAPH --> D1
  GW --> WAI
```

---

## Core Architectural Pillars

### 1. Four-Layer Memory Model
- **Episodic Memory (`episodes`, `conversation_sessions`)**: Preserves raw conversations, timestamps, source client (`web` / `mcp` / `api` / `import`), provider/model provenance, and immutable SHA-256 content digests. Consolidation never mutates raw episodes.
- **Semantic Memory (`memories`, `memory_versions`, `memory_evidence`)**: Extracts structured knowledge across 8 categories (`preference`, `personality_pattern`, `skill_knowledge`, `long_term_goal`, `relationship`, `life_experience`, `project`, `explicit_fact`). Enforces orthogonal `epistemic_type` (`objective_fact` | `user_statement` | `model_inference`) vs `review_status` (`unreviewed` | `pending_confirmation` | `confirmed` | `rejected`) per `ADR-003`. Updates keep version snapshots and link exact evidence spans. Deletion redacts historical snapshot text.
- **Relational Memory Graph (`graph_entities`, `graph_edges`, `memory_entity_links`)**: Implemented natively in D1 (`ADR-002`) with strict tenant scoping and bounded 1–2 hop traversal caps.
- **Sleep-Like Consolidation (`consolidation_runs`, `episode_summaries`)**: Periodic Cron (`0 19 * * *` UTC) and manual runs perform session summarization, strict equivalence deduplication (preserving numeric punctuation & negations), conflict detection, staleness flagging, and pattern abstraction without altering raw evidence.

### 2. Hybrid Retrieval & Token Budget Engine
- **Multi-Signal Ranking**: Combines neural vector similarity (`@cf/baai/bge-m3` 1024-dim via Vectorize or bounded D1 `Float32` LE cosine fallback, `ADR-001`), versioned CJK + ASCII FTS5/BM25 (`ADR-004`), exponential recency decay, importance, confidence, session context overlap, and 1–2 hop graph scores.
- **Relevance Floor & Zero-Flooding**: Enforces `minRelevanceThreshold` (`0.25`) so unrelated queries inject zero irrelevant memories, paired with greedy Token Budget packing (`maxMemoryTokens`, default `1200`) and near-duplicate suppression.

### 3. Multi-Model Gateway & Cross-Model Continuity
- Independent routing for **Chat**, **Extraction**, and **Embedding** models (`model_configs`), plus user-configured **Custom System Prompt / Persona** preserved automatically across model switches.
- Supports **OpenAI**, **Google Gemini**, **Anthropic Claude**, **DeepSeek**, **Cloudflare Workers AI**, **Ollama**, and deterministic **Mock**.
- Strictly separates commercial HTTP API keys from developer CLI subscriptions (`ADR-006`).
- Atomic daily USD spend reservations (`spend_reservations`) and usage ledger (`usage_ledger`) enforce per-user cost caps.

### 4. Official MCP Server & External Agent Sync
- **Streamable HTTP MCP (`2025-03-26`)** at `/mcp` (`ADR-005`) exposing 8 scoped tools:
  - `search_memory` (`memory:read`)
  - `create_memory` (`memory:write`)
  - `update_memory` (`memory:write`)
  - `delete_memory` (`memory:delete`)
  - `get_user_profile` (`profile:read`)
  - `get_recent_context` (`context:read`)
  - `get_memory_sources` (`memory:read`)
  - `consolidate_memory` (`memory:consolidate`)
- **Multi-Turn Sync API** accepts 1–12 turns or one historical text per request at `POST /api/v1/data/import-episodes`. Supply a stable `idempotencyKey` per batch for [safe retries](./CODEX_PME_INTEGRATION.md#32-hook-2--incremental-asynchronous-chat-sync-stop). Assistant replies never drive semantic extraction.
- **Profile pagination** applies the same filters to the REST and MCP views. Both report account-wide active and pending totals and up to 200 visible records per page. Pass `nextOffset` as `offset` until it is null. Keep `includeInferred` unchanged while paging.
- **Ready-Made Integrations**:
  - Antigravity global plugin template (`PreInvocation` recall + `Stop` async redacted sync + Stdio MCP bridge): [`packages/integrations/antigravity-pme-plugin/`](./packages/integrations/antigravity-pme-plugin/README.md)
  - GPT Codex CLI integration guide: [`CODEX_PME_INTEGRATION.md`](./CODEX_PME_INTEGRATION.md)

### 5. Security & Privacy Architecture
- **Default-Deny Auth & Multi-Tenant Isolation**: All `/api/v1/*` and `/mcp` routes require authenticated owner sessions (`__Host-pme_session` HTTPS cookie + CSRF + `Origin` check) or scoped Bearer PATs (`pme_...`). All 25 D1 tables enforce `(user_id, ...)` composite foreign keys.
- **Credential Protection**: Passwords hashed with PBKDF2-SHA256; commercial API keys encrypted at rest with AES-256-GCM + per-record AAD (`provider_credentials`) and never returned in plaintext or backup exports.
- **Prompt Injection & Memory Poisoning Defense**: Retrieved memories are isolated inside `<pme_memory_context>` untrusted-data fences; extraction and CRUD paths block instruction-override payloads and log security events to `audit_logs`.
- **Deletion** clears the current memory and its version text, removes search entries and links, and records a tombstone. New exports redact old deleted snapshots too. Raw conversations, their summaries and previously downloaded backups may still contain the same words.

---

## Repository Structure

```text
personal-memory-engine/
├── packages/
│   ├── shared/                 # Domain types, Zod schemas, CJK/BM25/vector/scoring/security/extraction algorithms
│   ├── worker/                 # Cloudflare Worker (Hono API, MCP server, D1 migrations, gateway, memory engine, tests)
│   ├── web/                    # Vue 3 + TypeScript Personal AI Workspace (9 views, Archival Instrument UI)
│   └── integrations/           # Secret-free Antigravity plugin template (hooks + MCP stdio bridge)
├── eval/                       # Repeatable synthetic multilingual evaluation dataset & benchmark runner
├── ARCHITECTURE.md             # Detailed system & dataflow specification
├── MEMORY_DESIGN.md            # Memory schema, scoring, graph & consolidation design
├── SECURITY.md                 # Threat model, crypto, auth & privacy controls
├── DEPLOYMENT.md               # Cloudflare Free Tier setup & operations runbook
├── CODEX_PME_INTEGRATION.md    # Turnkey GPT Codex MCP + Hooks integration guide
├── LICENSE                     # MIT License
```

---

## Verified Test, Benchmark & Production Metrics

| Verification Suite | Verified Result |
| :--- | :--- |
| TypeScript (`npm run typecheck`) | **0 errors** across `@pme/shared`, `@pme/worker`, `@pme/web` |
| Unit + Real Miniflare D1/FTS5 Integration (`npm test`) | **42 / 42 passed** (auth, multi-model, temporal graph intervals & evidence, alias lookup, zero-injection, conflict, cascade delete, MCP `403`, atomic V1/V2 restore, tombstones) |
| Multilingual Synthetic Eval (`npm run eval` -> [`eval/reports/latest.md`](./eval/reports/latest.md)) | **Recall@5: 87.5%** · **Precision@5: 93.3%** · **Extraction: 100% (8/8)** · **Conflict: 100% (3/3)** · **Adversarial: 100% (3/3)** · **Leaks: 0** · **Avg Injected: 62 tokens** |
| Prior Cloudflare release E2E (`12/12`, not rerun for this revision) | **DeepSeek `deepseek-flash` ↔ Workers AI Llama 3.1 8B + `@cf/baai/bge-m3` (1024d)** cross-session recall, versioned correction, injection block, secret-free export, cascade delete, live HTTPS `/mcp` (`8` tools, `403` scope isolation) |
| Local production build | Worker dry run `97.26 KiB` gzip · Vue 3 SPA `77.31 kB` JS / `9.50 kB` CSS gzip |

---

## Quick Start

### Local Development (Node >= 20)
```bash
npm install
npm run db:migrate:local
npm run dev:worker   # http://127.0.0.1:8787
npm run dev:web      # http://127.0.0.1:5173
```

### Verification Commands
```bash
npm run typecheck    # Strict type checks across all workspaces
npm test             # Unit + Miniflare local D1/FTS5 integration & security suite
npm run eval         # Repeatable synthetic multilingual memory benchmark
npm run build        # Production build of shared, web SPA, and worker dry-run
```

### Production Deployment (Cloudflare Free Tier)
See [`DEPLOYMENT.md`](./DEPLOYMENT.md) for full `wrangler` D1 provisioning, remote migrations, `wrangler secret bulk`, and `wrangler deploy` instructions.

---

## Documentation Index
- [System Architecture (`ARCHITECTURE.md`)](./ARCHITECTURE.md)
- [Memory Engine Design (`MEMORY_DESIGN.md`)](./MEMORY_DESIGN.md)
- [Security & Privacy Model (`SECURITY.md`)](./SECURITY.md)
- [Deployment & Operations (`DEPLOYMENT.md`)](./DEPLOYMENT.md)
- [GPT Codex Integration Guide (`CODEX_PME_INTEGRATION.md`)](./CODEX_PME_INTEGRATION.md)
