# Security & Privacy Architecture (SECURITY.md)

Security and privacy take strict precedence over development velocity. PME stores deeply personal longitudinal data and MUST defend against unauthorized access, credential leakage, prompt injection, memory poisoning, and incomplete deletion.

---

## 1. Threat Model & Mandatory Controls

| Threat | Mitigation Implemented in PME |
| :--- | :--- |
| **Anonymous / Unauthorized Access** | Default-deny middleware on all `/api/v1/*` and `/mcp` routes (only `/api/v1/health`, `/api/v1/auth/login`, `/api/v1/auth/register` [single-owner lockable] are public). All unauthenticated requests fail closed with `401 Unauthorized`. |
| **Credential Theft (Password / Tokens)** | Passwords hashed with Web Crypto `PBKDF2-HMAC-SHA256` (per-user algorithm, iterations, and 16-byte salt stored in D1; rate-limited prior to KDF; used strictly on setup/login/rehash). Ordinary authenticated requests use **256-bit random opaque tokens** stored exclusively as indexed SHA-256 digests in `auth_sessions` (separate from `conversation_sessions`) and `api_tokens` (MCP/PAT) with expiry and revocation. Browser cookies use host-only `__Host-` / `HttpOnly` / `SameSite=Lax` (`Secure` over HTTPS) paired with exact `Origin` and CSRF header validation on cookie-authenticated mutations. Initial registration is protected by a bootstrap secret or atomic single-owner claim. |
| **Third-Party LLM API Key Leakage** | Commercial API keys (OpenAI, Gemini, Anthropic, DeepSeek) encrypted server-side using `AES-256-GCM` with per-record 96-bit random IV, `key_id` for rotation, and AAD binding (`user_id|provider|record_id`). Keys are NEVER returned in API responses (only masked last-4 suffix) and NEVER stored in frontend `localStorage`. Each credential is bound to an approved provider endpoint. |
| **MCP Over-Privileged Tool Execution** | Each MCP token carries explicit least-privilege scopes (`memory:read`, `memory:write`, `memory:delete`, `memory:consolidate`, `profile:read`, `context:read`). Tool execution checks both ownership (`user_id`) and required scope, returning `403 Forbidden` on violation. `/mcp` validates `Origin` header against configured allowlist to prevent DNS rebinding / CSRF. |
| **Prompt Injection via Stored Memories** | Retrieved memories and historical conversations are treated strictly as **untrusted data**, never system instructions. Prompt builder wraps memories inside `<pme_memory_context untrusted="true">` with explicit system-level isolation instructions and strips/escapes control tag spoofing (`</pme_memory_context>`, `SYSTEM:`, `<|im_start|>`). |
| **Memory Poisoning Attacks** | Extraction & creation pipelines pass every candidate through `detectMemoryPoisoning()` blocking imperative instruction patterns targeting AI behavior, tool invocation, system prompt override, or data exfiltration. Blocked attempts are logged in `audit_logs` with `severity = 'warning'` and rejected/quarantined. |
| **Silent Inference Solidification** | Model inferences cannot auto-promote to `objective_fact`; sensitive inferences are quarantined as `pending_confirmation` and excluded from prompt injection until explicitly approved by the owner. |
| **Deleted semantic memories** | Deletion clears the current text and all stored version bodies in one transaction. Export redacts old deleted snapshots even if deletion predates this change. The original conversation, summaries, separately inferred records and earlier downloads have independent lifetimes. Suppression tombstones protect future extraction and restores when requested. The local vector is removed immediately and remote deletion is queued when configured. |
| **Abuse / Runaway LLM Spend** | Per-user sliding-window request rate limiter (e.g., 60 req/min API, 20 chat turns/min) plus configurable daily token & USD budget cap (`daily_usd_limit`, default `$2.00`) enforced prior to outbound LLM calls. |
| **Transport Security** | HTTPS-only in Cloudflare production (`HSTS`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, strict CORS allowlist). |

---

## 2. Backup, Export & Retention Policy

1. **Export**: Authenticated owner can export complete personal data (profile, sessions, episodes, memories, version history, graph entities/edges, consolidation logs, audit logs — **excluding** encrypted third-party API secrets and password hashes) as versioned JSON (`pme_backup_v1`).
2. **Restore**: Authenticated owner can restore from a validated `pme_backup_v1` archive (schema-validated via Zod), atomically rebuilding D1 tables, FTS5 index, and vector index.
3. **Retention Window**:
   - Active database deletions take effect **immediately** across REST, Chat Retrieval, and MCP endpoints.
   - Optional R2 encrypted snapshots (if enabled by user) follow a configurable retention period (default `30 days`, maximum `90 days`) and are purged automatically by the daily Cron Trigger after expiration. Users are explicitly informed in the Privacy Center that deleting a live memory does not retroactively rewrite offline JSON exports they previously downloaded locally.

---

## 3. Audit Trail (`audit_logs`)

Immutable security & mutation ledger recording:
- `auth.login_success`, `auth.login_failed`, `auth.token_created`, `auth.token_revoked`
- `memory.created`, `memory.updated`, `memory.confirmed`, `memory.deleted`, `memory.poisoning_blocked`
- `mcp.tool_called`, `mcp.scope_denied`
- `provider.key_saved`, `provider.key_deleted`, `budget.limit_exceeded`
- `data.exported`, `data.restored`

Every record captures `id`, `user_id`, `actor_type` (`user` | `mcp_token` | `cron` | `system`), `actor_id`, `action`, `resource_type`, `resource_id`, `detail_json`, `created_at`.

---

## 4. Test & Evaluation Privacy Rule

All unit tests, integration tests, browser QA sessions, and `eval/` datasets MUST exclusively use fabricated synthetic personas and synthetic conversations. Real user data MUST NEVER be committed to Git or sent to external APIs during testing.
