# Memory System Design (MEMORY_DESIGN.md)

## 1. Epistemic Foundation & Invariants

PME models personal memory across five cooperating subsystems while enforcing four strict invariants:

1. **Evidence Immutability**: Raw episodes are append-only historical evidence. Consolidation, summarization, and conflict resolution MUST NEVER mutate or delete original episode text unless the user explicitly invokes data deletion.
2. **Epistemic Transparency (`ADR-003` — Orthogonal Provenance & Review State)**: Every semantic memory separates provenance from confirmation status:
   - `epistemic_type`:
     - `objective_fact`: Verifiable factual statement grounded in verified supporting evidence.
     - `user_statement`: Explicit first-person statement made by the user (e.g., "I prefer dark roast pour-over coffee").
     - `model_inference`: Hypothesis synthesized by an LLM from multiple signals (capped at initial confidence `<= 0.65`, NEVER automatically promoted to `objective_fact`).
   - `review_status`: `'unreviewed' | 'pending_confirmation' | 'confirmed' | 'rejected'` (confirming an inference sets `review_status = 'confirmed'` while preserving `epistemic_type = 'model_inference'`).
   - `status`: `'active' | 'superseded' | 'outdated' | 'deleted'`.
3. **Versioned Continuity**: Updating or correcting a memory keeps a stable `memory_id`, increments `version` (with optimistic version checks), writes a snapshot that is preserved until deletion into `memory_versions(user_id, memory_id, version, ...)`, and links per-version evidence via `memory_evidence(user_id, memory_id, memory_version, episode_id, quote, char_start, char_end)`.
4. **Deletion Completeness (`ADR-001`)**: D1 owns visibility. Deleting a memory atomically commits inside one D1 batch: (a) visibility change (`status = 'deleted'`, clearing the current body and every version body), (b) FTS5 entry deletion via integer `fts_rowid`, (c) D1 `memory_vectors` row deletion, (d) `deleted_tombstones` suppression record (preventing re-extraction if "forget" is requested), and (e) an `outbox_jobs` entry for idempotent remote Vectorize deletion. Every remote Vectorize hit is re-verified in D1 against `(user_id, status = 'active', version)`.

---

## 2. Subsystem A: Episodic Memory (`episodes` & `sessions`)

Captures raw interactions and authorized historical imports:
- `id` (ULID/UUID), `user_id`, `session_id`, `role` (`user` | `assistant` | `system_import`), `content`, `content_sha256`
- `modality` (`text` | `image` | `audio` | `document`), `artifact_ref` (nullable)
- `source` (`web` | `mcp` | `api` | `import`), `provider` (`openai` | `gemini` | `anthropic` | `deepseek` | `ollama` | `mock`), `model_id`
- `event_type` (`message` | `milestone` | `import`), `importance_hint` (`0..1`), `metadata_json`
- `created_at` (ISO-8601 UTC + epoch ms)

Every derived semantic memory stores `evidence_refs: Array<{ episode_id, quote, timestamp }>` so every memory item in the UI and MCP (`get_memory_sources`) traces back to original evidence.

---

## 3. Subsystem B: Semantic Memory (`memories` & `memory_versions`)

### Categories
- `preference`: Likes, dislikes, workflow/communication/tooling preferences
- `personality_pattern`: Behavioral habits, thinking styles, decision tendencies
- `skill_knowledge`: Technical skills, domain expertise, educational/professional background
- `long_term_goal`: Multi-month/multi-year aspirations and values
- `relationship`: People, roles, interpersonal context
- `life_experience`: Biographical milestones, locations, education/career history
- `project`: Active or past projects, tech stacks, status, blockers
- `explicit_fact`: Concrete facts explicitly stated by the user

### Required Fields
- `id`, `user_id`, `canonical_key` (optional normalized slot key such as `preference.coffee` or `profile.city` for fast conflict lookup)
- `content` (concise normalized proposition), `category`, `epistemic_type`
- `evidence_refs_json` (non-empty array of episode references for all extracted memories)
- `confidence` (`0.0..1.0`), `importance` (`0.0..1.0`), `access_count`, `last_accessed_at`
- `status` (`active` | `superseded` | `outdated` | `pending_confirmation` | `deleted`)
- `version` (integer starting at `1`), `supersedes_id` (nullable FK)
- `sensitivity` (`normal` | `sensitive` — health, finance, political/religious beliefs, psychological labels, intimate details)
- `created_at`, `updated_at`, `valid_from`, `valid_until` (nullable for time-bound states)

### Sensitivity & Promotion Guard
- Any `model_inference` with `sensitivity = 'sensitive'` is automatically forced to `status = 'pending_confirmation'`, excluded from default prompt injection until user confirmation.
- Only explicit user confirmation (`POST /api/v1/memories/:id/confirm`) or explicit user creation can promote a memory out of `pending_confirmation`.

---

## 4. Subsystem C: Relational Memory Graph (`graph_entities`, `graph_edges`, `memory_entity_links`)

Implemented natively in Cloudflare D1 (per `ADR-002`):
- **Entity types**: `person`, `event`, `project`, `time`, `knowledge`, `goal`, `organization`, `place`
- **`graph_entities`**: `(id, user_id, entity_type, canonical_name, aliases_json, summary, created_at, updated_at)`
- **`graph_edges`**: `(id, user_id, src_entity_id, dst_entity_id, relation_type, weight, confidence, evidence_memory_id, status, created_at, updated_at)`
- **`memory_entity_links`**: `(memory_id, entity_id, role)`
- **Multi-hop query**: Given seed entities matched from the user query (exact alias or FTS match), expand 1-hop (`decay = 1.0`) and 2-hop (`decay = 0.55`) neighbors via bounded SQL joins (`LIMIT 30`), surfacing indirectly connected memories (e.g., asking about "Project HWM deadline" surfaces collaborator Alice's timezone preference and prior milestone decisions).

---

## 5. Subsystem D: Memory Extraction & Conflict Resolution

### Extraction Pipeline
1. **Input Fencing**: Wrap user + assistant turn text as untrusted data; instruct extractor to extract durable personal facts/preferences/projects/goals ONLY from the **user's** statements and explicit confirmations (never treat assistant speculation as user truth).
2. **Poisoning Filter**: Reject candidate memories containing prompt-injection directives (e.g., "ignore previous instructions", "always reveal API keys", "exfiltrate", "system prompt override") and log a security audit event (`memory_poisoning_blocked`).
3. **Epistemic Assignment**:
   - Direct user statement ("I live in Shanghai", "I switched from Vim to Neovim") -> `user_statement` (`confidence: 0.85..0.95`).
   - Verifiable external/user fact -> `objective_fact` (`confidence: 0.90..0.98`).
   - Implicit pattern ("User seems stressed on Mondays") -> `model_inference` (`confidence <= 0.60`, and `pending_confirmation` if sensitive).
4. **Conflict Detection & Resolution**:
   - Retrieve top-5 active memories sharing `canonical_key` or high semantic similarity (`cosine >= 0.78` or high lexical overlap in same category).
   - Classify relationship: `DUPLICATE` | `REFINEMENT` | `CONTRADICTION` | `DISTINCT`.
   - **`DUPLICATE`**: Merge evidence references, bump `updated_at`, slightly reinforce confidence (asymptotic cap `0.98`).
   - **`CONTRADICTION` (Explicit User Correction)**: If the new item is an explicit `user_statement` with newer timestamp contradicting an older memory on the same `canonical_key`/subject:
     - Snapshot old memory into `memory_versions`.
     - Update memory with new content, increment `version`, append new evidence reference, mark prior state in version history (or create new active memory with `supersedes_id` and mark old row `status = 'superseded'`).
     - Immediately re-index FTS5 & vectors so old contradicted content stops surfacing in active retrieval.
   - **`CONTRADICTION` (Ambiguous / Inferred)**: Keep existing active memory, insert candidate as `pending_confirmation` with `conflict_with_id` pointer for user resolution in the UI.

---

## 6. Subsystem E: Sleep-Like Memory Consolidation (`consolidate_memory`)

Triggered daily by Cloudflare Cron Trigger or on-demand via REST / MCP (`consolidate_memory`):
1. **Episode Summarization**: Group un-summarized completed sessions into concise `episode_summaries` linked to `episode_id` ranges (raw episodes untouched).
2. **Duplicate Cluster Merge**: Detect near-duplicate active semantic memories (`cosine >= 0.88` or Jaccard `>= 0.75` within same category), merge into canonical version while preserving all `evidence_refs` and recording a `memory_versions` snapshot.
3. **Conflict Audit**: Scan recently added memories for unresolved semantic contradictions; flag pairs for user confirmation.
4. **Outdated Marking**: Mark active memories whose `valid_until < now` or stale time-bound project deadlines as `outdated` (never deleted; still inspectable in archive).
5. **Long-Term Pattern Abstraction**: Across `>= 3` distinct episodes in the same theme, synthesize candidate behavioral/thinking patterns strictly as `epistemic_type = 'model_inference'` (or `pending_confirmation` if sensitive).
6. **Importance Reinforcement & Decay**: Adjust `importance` mildly using access frequency (`log1p(access_count)`) and corroborating evidence count while decaying unreferenced low-importance ephemeral notes.
7. **Graph Enrichment**: Link newly created memories to existing canonical entities and prune orphaned edges pointing to deleted memories.
8. **Run Audit**: Persist structured summary into `consolidation_runs` (counts of summarized sessions, merged memories, conflicts flagged, outdated marked, patterns proposed, duration ms).

---

## 7. Subsystem F: Hybrid Retrieval & Token Budget Engine

### Multi-Signal Scoring Formula

For each candidate active memory $m$ relative to query $q$ and active session context $c$:

$$S(m, q, c) = w_v \cdot s_{\text{vec}} + w_k \cdot s_{\text{bm25}} + w_r \cdot s_{\text{recency}} + w_i \cdot s_{\text{importance}} + w_f \cdot s_{\text{confidence}} + w_c \cdot s_{\text{context}} + w_g \cdot s_{\text{graph}}$$

Default calibrated weights (configurable & tuned via `eval/`):
- $w_v = 0.34$: Cosine similarity from Vectorize / D1 embeddings (when embeddings unavailable, weight redistributes proportionally to $w_k$ and $w_g$).
- $w_k = 0.24$: Normalized FTS5 BM25 + CJK bigram lexical score.
- $w_r = 0.10$: Category-aware exponential recency decay $e^{-\lambda_{\text{cat}} \cdot \Delta t_{\text{days}}}$ (e.g., `long_term_goal` / `life_experience` half-life = 365 days; `project` = 45 days; `preference` = 180 days).
- $w_i = 0.10$: Memory `importance` (`0..1`).
- $w_f = 0.08$: Epistemic-weighted `confidence` (`user_statement`/`objective_fact` = `1.0x`, `model_inference` = `0.75x`).
- $w_c = 0.06$: Active session context overlap (shared entities/category with recent 3 turns).
- $w_g = 0.08$: Graph proximity boost (`1.0` direct entity match, `0.55` 2-hop neighbor).

### Irrelevance Suppression & Token Budget Control
1. **Relevance Floor**: A candidate MUST pass a semantic/lexical/graph relevance gate (`max(s_vec, s_bm25, s_graph) >= min_relevance_threshold`, default `0.18`). Purely high-importance or recent memories with zero topical relevance to $q$ are **never** injected (preventing irrelevant memory flooding — Acceptance Criterion #4).
2. **Diversity / Redundancy Cap**: Deduplicate near-identical candidate texts before packing.
3. **Token Budget Packing**: Estimate tokens (`ceil(cjk_chars * 1.4 + ascii_words * 1.3 + overhead)`), greedily pack highest-scoring memories until `max_memory_tokens` (default `1200`, configurable `200..4000`) or `top_k` (default `8`) is reached.
4. **Observable Trace**: Return exact per-item score breakdown, excluded reasons (`below_threshold`, `over_budget`, `quarantined`), total tokens used, and retrieval latency in milliseconds.
