# System Architecture (ARCHITECTURE.md)

## 1. Vision & Positioning in HWM

**Personal Memory Engine (PME)** is Layer 1 (Personal Long-Term Memory Infrastructure) of **HWM (Hierarchical World Memory)**. It decouples a user's longitudinal personal memory from any single AI vendor so that conversations across OpenAI GPT, Google Gemini, Anthropic Claude, DeepSeek, Ollama, and external MCP-compatible agents continuously read from and contribute to one auditable, user-owned memory substrate.

## 2. High-Level Architecture

```text
+-----------------------------------------------------------------------------+
|  Clients                                                                    |
|  [Vue 3 Personal AI Workspace]      [External Agents: Gemini / Codex / MCP] |
+-----------------+----------------------------------------+------------------+
                  | HTTPS (Session Cookie / Bearer JWT)    | HTTPS (Scoped MCP Bearer)
                  v                                        v
+-----------------------------------------------------------------------------+
|  Cloudflare Worker (Hono Runtime — Single Edge Entry Point)                 |
|  +-----------------------+  +--------------------+  +--------------------+  |
|  | Auth & Security Guard |  | REST API (/api/v1) |  | MCP Server (/mcp)  |  |
|  | - Default-deny auth   |  | - Chat + SSE       |  | - Streamable HTTP  |  |
|  | - Rate & cost caps    |  | - Memory CRUD      |  | - 8 standard tools |  |
|  | - Origin & scope chk  |  | - Graph & Profile  |  | - Scope isolation  |  |
|  | - Audit logger        |  | - Export / Restore |  |                    |  |
|  +-----------+-----------+  +---------+----------+  +---------+----------+  |
|              +------------------------+-----------------------+             |
|                                       v                                     |
|  +-----------------------------------------------------------------------+  |
|  | Core Memory Services                                                  |  |
|  | [Episodic Store] [Semantic Store] [Relational Graph] [Consolidation]  |  |
|  | [Extraction Pipeline + Injection Fence]  [Hybrid Retrieval + Budget]  |  |
|  +------------------------------------+----------------------------------+  |
|                                       v                                     |
|  +-----------------------------------------------------------------------+  |
|  | Model Gateway (Independent Chat / Extraction / Embedding Routing)     |  |
|  | OpenAI | Gemini | Anthropic | DeepSeek | Ollama | CF Workers AI | Mock|  |
|  +-----------------------------------------------------------------------+  |
+-------------------+-------------------------+------------------+------------+
                    |                         |                  |
                    v                         v                  v
         +--------------------+   +----------------------+  +------------+
         | Cloudflare D1      |   | Cloudflare Vectorize |  | R2 (Opt.)  |
         | - Relational data  |   | (or D1 Cosine Fallbk)|  | Snapshots  |
         | - FTS5 (CJK bigram)|   +----------------------+  +------------+
         | - Graph tables     |
         | - Audit & Usage    |   +----------------------+
         +--------------------+   | Cron Trigger (1/day) |
                                  | Offline Consolidation|
                                  +----------------------+
```

## 3. Monorepo Layout

```text
personal-memory-engine/
├── AGENTS.md                 # Dual-agent collaboration contract
├── TASKS.md                  # Phased backlog & ownership
├── PROGRESS.md               # Verified engineering log
├── DECISIONS.md              # ADRs
├── REVIEW.md                 # Cross-agent reviews
├── ARCHITECTURE.md           # This document
├── MEMORY_DESIGN.md          # Memory structures & algorithms
├── SECURITY.md               # Threat model & controls
├── DEPLOYMENT.md             # Cloudflare Free Tier & runbook
├── package.json              # npm workspaces root
├── tsconfig.base.json        # Shared strict TS config
├── scripts/
│   └── codex_bridge.py       # Gemini -> Codex CLI interop wrapper
├── packages/
│   ├── shared/               # Schemas, epistemic types, tokenizer, token budget, injection fence
│   ├── worker/               # Hono API, MCP server, D1 migrations, Model Gateway, Memory Engine
│   └── web/                  # Vue 3 + TypeScript Personal AI Workspace
└── eval/                     # Synthetic dataset + automated retrieval/extraction/conflict evaluator
```

## 4. Cloudflare Free Tier Engineering Budget & Degradation Strategy

| Service | Free Tier Limit | PME Expected Personal Load | Engineering Guardrail / Free Degradation |
| :--- | :--- | :--- | :--- |
| **Workers** | 100k req/day; **10 ms CPU/invoc**; 128 MB RAM; 50 subrequests | ~500–2,000 req/day | Keep scoring & CJK tokenization `O(N)` over capped candidate sets (`<=200`). LLM network I/O does not consume CPU budget. |
| **D1** | 5M rows read/day; 100k rows written/day; 5 GB; 50 queries/invoc | ~10k reads/day; ~1k writes/day | Use `db.batch()` for multi-statement transactions; keep queries per chat turn `<=12`. |
| **Vectorize** | 30M queried dims/mo; 5M stored dims/mo | ~3k memories * 768 dims = 2.3M stored dims | Dual adapter (`ADR-001`): native Vectorize in cloud, automatic D1 cosine fallback locally or if Vectorize binding is absent. |
| **Workers AI** | 10,000 Neurons/day (no card required) | Optional zero-cost embeddings (`@cf/baai/bge-m3`) | Configurable as default zero-cost embedding provider when user has no commercial embedding API key. |
| **R2** | 10 GB/mo free (account activation may require payment method on file) | Optional encrypted snapshots | Strictly optional (`env.BACKUP_BUCKET?`). Default backup/export works directly via authenticated streaming JSON download & restore API. |
| **Cron Triggers** | 3 triggers/Worker | 1 daily consolidation trigger | Single schedule (`0 19 * * *` UTC) processes bounded batches per run to respect 10 ms CPU limit; manual `consolidate_memory` supports chunked cursor pagination. |

## 5. End-to-End Chat + Memory Data Flow

1. **Authenticate & Guard**: Validate session/PAT, enforce rate limit & daily spend cap.
2. **Persist User Episode**: Insert immutable raw turn into `episodes` with SHA-256 content hash, timestamp, session ID, source (`web` | `api` | `mcp`), and target model metadata.
3. **Hybrid Retrieval (`< 80 ms` target)**:
   - Tokenize query (CJK bigram + ASCII) for D1 FTS5 BM25 search.
   - Generate query embedding (via configured embedding provider or graceful lexical+graph degradation if embedding provider unavailable).
   - Fetch top candidates from Vectorize / D1 vectors + FTS5 + 1–2 hop relational graph expansion.
   - Score candidates using composite formula (vector + BM25 + recency + importance + confidence + context + graph).
   - Pack top candidates within `max_memory_tokens` budget (default `1200` tokens), strictly excluding `deleted`, `superseded`, and unconfirmed sensitive `quarantined` items.
   - Record full `RetrievalTrace` (latency, scores, excluded counts, token usage).
4. **Prompt Construction with Untrusted Data Fence**:
   - System instructions strictly separated from retrieved memories wrapped in delimited `<pme_memory_context untrusted="true">...</pme_memory_context>` data blocks with explicit anti-injection directive.
5. **Model Gateway Execution**:
   - Stream response from selected chat provider (OpenAI, Gemini, Anthropic, DeepSeek, Ollama, or test mock).
   - Persist assistant episode turn and log token usage + estimated USD cost to `usage_ledger`.
6. **Asynchronous Memory Extraction** (via `ctx.waitUntil()` in Workers or synchronous toggle in tests):
   - Run extraction prompt (using cheaper configured `extraction_model` or deterministic rule+LLM hybrid extractor) on the new exchange.
   - Classify each candidate into epistemic tier (`objective_fact` | `user_statement` | `model_inference` | `pending_confirmation`), attach `episode_id` evidence pointer, run injection/poisoning filter, detect conflicts against existing active memories, version-supersede clear corrections, or flag ambiguous conflicts for user review.
   - Update FTS5, vector index, and graph links atomically.

## 6. Multimodal & HWM Future Extensibility

PME's `episodes` table includes `modality` (`text` | `image` | `audio` | `document`) and `artifact_ref` (future R2 object key + MIME + transcript/caption metadata), enabling future HWM layers (Episodic Media Memory, World State Graph, Procedural Skills) without breaking Layer 1 schemas.
