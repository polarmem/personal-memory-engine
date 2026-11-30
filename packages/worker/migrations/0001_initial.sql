-- All time columns store Unix epoch milliseconds. STRICT tables enforce integer storage.
CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_algo TEXT NOT NULL,
    password_iterations INTEGER NOT NULL CHECK (password_iterations > 0),
    password_salt ANY NOT NULL CHECK (typeof(password_salt) IN ('text', 'blob')),
    password_hash ANY NOT NULL CHECK (typeof(password_hash) IN ('text', 'blob')),
    daily_usd_limit REAL NOT NULL DEFAULT 0 CHECK (daily_usd_limit >= 0),
    restore_generation INTEGER NOT NULL DEFAULT 0 CHECK (restore_generation >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= created_at),
    revoked_at INTEGER CHECK (revoked_at >= created_at),
    UNIQUE (user_id, id)
) STRICT;

CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json) AND json_type(scopes_json) = 'array' AND json_array_length(scopes_json) BETWEEN 1 AND 6),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= created_at),
    revoked_at INTEGER CHECK (revoked_at >= created_at),
    UNIQUE (user_id, id)
) STRICT;

CREATE TRIGGER api_tokens_check_insert_scopes BEFORE INSERT ON api_tokens
BEGIN
    SELECT CASE WHEN count(*) <> count(DISTINCT value) OR count(*) <> count(CASE WHEN value IN ('memory:read','memory:write','memory:delete','memory:consolidate','profile:read','context:read') THEN 1 END) THEN RAISE(ABORT, 'invalid token scopes') END FROM json_each(NEW.scopes_json);
END;

CREATE TRIGGER api_tokens_check_updated_scopes BEFORE UPDATE OF scopes_json ON api_tokens
BEGIN
    SELECT CASE WHEN count(*) <> count(DISTINCT value) OR count(*) <> count(CASE WHEN value IN ('memory:read','memory:write','memory:delete','memory:consolidate','profile:read','context:read') THEN 1 END) THEN RAISE(ABORT, 'invalid token scopes') END FROM json_each(NEW.scopes_json);
END;

CREATE TABLE provider_credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('openai','gemini','anthropic','deepseek')),
    endpoint_url TEXT NOT NULL,
    key_id TEXT NOT NULL,
    iv ANY NOT NULL CHECK (typeof(iv) IN ('blob','text')),
    ciphertext ANY NOT NULL CHECK (typeof(ciphertext) IN ('blob','text')),
    aad_context TEXT NOT NULL,
    masked_suffix TEXT NOT NULL CHECK (length(masked_suffix) = 4),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, provider),
    UNIQUE (user_id, id)
) STRICT;

CREATE TABLE model_configs (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    chat_json TEXT NOT NULL CHECK (json_valid(chat_json) AND json_type(chat_json) = 'object'),
    extraction_json TEXT NOT NULL CHECK (json_valid(extraction_json) AND json_type(extraction_json) = 'object'),
    embedding_json TEXT NOT NULL CHECK (json_valid(embedding_json) AND json_type(embedding_json) = 'object'),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE conversation_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    closed_at INTEGER CHECK (closed_at >= created_at),
    UNIQUE (user_id, id)
) STRICT;

CREATE TABLE episodes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user','assistant','system_import')),
    content TEXT NOT NULL CHECK (length(content) <= 131072),
    content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
    modality TEXT NOT NULL CHECK (modality IN ('text','image','audio','document')),
    artifact_ref TEXT,
    source TEXT NOT NULL CHECK (source IN ('web','mcp','api','import')),
    provider TEXT CHECK (provider IN ('openai','gemini','anthropic','deepseek','ollama','workers_ai','mock')),
    model_id TEXT,
    event_type TEXT NOT NULL CHECK (event_type IN ('message','milestone','import')),
    importance_hint REAL NOT NULL CHECK (importance_hint BETWEEN 0 AND 1),
    metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    UNIQUE (user_id, id),
    FOREIGN KEY (user_id, session_id) REFERENCES conversation_sessions(user_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX episodes_session_time ON episodes(user_id, session_id, created_at, id);

CREATE TABLE episode_summaries (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 8192),
    stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0,1)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, id),
    FOREIGN KEY (user_id, session_id) REFERENCES conversation_sessions(user_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX episode_summaries_session ON episode_summaries(user_id, session_id);

CREATE TABLE summary_episodes (
    user_id TEXT NOT NULL,
    summary_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    PRIMARY KEY (user_id, summary_id, episode_id),
    FOREIGN KEY (user_id, summary_id) REFERENCES episode_summaries(user_id, id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, episode_id) REFERENCES episodes(user_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX summary_episodes_episode ON summary_episodes(user_id, episode_id);

-- Allocate by incrementing last_id and selecting it into one new memory in the same D1 batch.
-- Use that memory's stored fts_rowid for all subsequent FTS writes in the batch.
CREATE TABLE fts_rowid_seq (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    last_id INTEGER NOT NULL CHECK (last_id BETWEEN 0 AND 9007199254740991)
) STRICT;
INSERT INTO fts_rowid_seq (singleton, last_id) VALUES (1, 0);

CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    fts_rowid INTEGER NOT NULL UNIQUE CHECK (fts_rowid BETWEEN 1 AND 9007199254740991),
    content TEXT NOT NULL CHECK (length(content) <= 8192),
    category TEXT NOT NULL CHECK (category IN ('preference','personality_pattern','skill_knowledge','long_term_goal','relationship','life_experience','project','explicit_fact')),
    epistemic_type TEXT NOT NULL CHECK (epistemic_type IN ('objective_fact','user_statement','model_inference')),
    review_status TEXT NOT NULL CHECK (review_status IN ('unreviewed','pending_confirmation','confirmed','rejected')),
    status TEXT NOT NULL CHECK (status IN ('active','superseded','outdated','deleted')),
    sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','sensitive')),
    canonical_key TEXT,
    single_valued INTEGER NOT NULL DEFAULT 0 CHECK (single_valued IN (0,1)),
    confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    importance REAL NOT NULL CHECK (importance BETWEEN 0 AND 1),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    generation_id INTEGER NOT NULL DEFAULT 0 CHECK (generation_id >= 0),
    conflict_with_id TEXT,
    supersedes_id TEXT,
    access_count INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0),
    last_accessed_at INTEGER CHECK (last_accessed_at >= 0),
    valid_from INTEGER CHECK (valid_from >= 0),
    valid_until INTEGER CHECK (valid_until >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, id),
    FOREIGN KEY (user_id, conflict_with_id) REFERENCES memories(user_id, id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (user_id, supersedes_id) REFERENCES memories(user_id, id) DEFERRABLE INITIALLY DEFERRED,
    CHECK (valid_from <= valid_until),
    CHECK ((status = 'deleted' AND content = '') OR (status <> 'deleted' AND length(trim(content, char(9,10,11,12,13,32))) > 0)),
    CHECK (epistemic_type <> 'model_inference' OR ((version <> 1 OR confidence <= 0.65) AND (sensitivity <> 'sensitive' OR review_status <> 'unreviewed')))
) STRICT;
CREATE UNIQUE INDEX memories_active_single_key ON memories(user_id, canonical_key)
WHERE status = 'active' AND single_valued = 1 AND canonical_key IS NOT NULL;
CREATE INDEX memories_status_time ON memories(user_id, status, updated_at);
CREATE INDEX memories_conflict ON memories(user_id, conflict_with_id) WHERE conflict_with_id IS NOT NULL;
CREATE INDEX memories_supersedes ON memories(user_id, supersedes_id) WHERE supersedes_id IS NOT NULL;

CREATE TABLE memory_versions (
    user_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json) AND json_type(snapshot_json) = 'object'
        AND json_extract(snapshot_json, '$.userId') IS user_id
        AND json_extract(snapshot_json, '$.id') IS memory_id
        AND json_type(snapshot_json, '$.version') IS 'integer'
        AND json_extract(snapshot_json, '$.version') IS version),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    PRIMARY KEY (user_id, memory_id, version),
    FOREIGN KEY (user_id, memory_id) REFERENCES memories(user_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE memory_evidence (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    memory_version INTEGER NOT NULL CHECK (memory_version > 0),
    episode_id TEXT NOT NULL,
    quote TEXT NOT NULL CHECK (length(quote) BETWEEN 1 AND 8192),
    char_start INTEGER NOT NULL CHECK (char_start >= 0),
    char_end INTEGER NOT NULL CHECK (char_end > char_start),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    UNIQUE (user_id, id),
    FOREIGN KEY (user_id, memory_id, memory_version) REFERENCES memory_versions(user_id, memory_id, version) ON DELETE CASCADE,
    FOREIGN KEY (user_id, episode_id) REFERENCES episodes(user_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX memory_evidence_version ON memory_evidence(user_id, memory_id, memory_version);
CREATE INDEX memory_evidence_episode ON memory_evidence(user_id, episode_id);

-- Application batches insert, replace, or delete FTS entries using rowid = memories.fts_rowid.
CREATE VIRTUAL TABLE memories_fts USING fts5(content_tokens, category UNINDEXED, user_id UNINDEXED, memory_id UNINDEXED);

CREATE TABLE memory_vectors (
    user_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    memory_version INTEGER NOT NULL CHECK (memory_version > 0),
    embedding_space_id TEXT NOT NULL,
    dimensions INTEGER NOT NULL CHECK (dimensions > 0),
    vector BLOB NOT NULL CHECK (length(vector) = 4 * dimensions),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    PRIMARY KEY (user_id, memory_id, embedding_space_id),
    FOREIGN KEY (user_id, memory_id, memory_version) REFERENCES memory_versions(user_id, memory_id, version) ON DELETE CASCADE
) STRICT;
CREATE INDEX memory_vectors_space ON memory_vectors(user_id, embedding_space_id);

-- Suppression records survive physical deletion of the source memory.
CREATE TABLE deleted_tombstones (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    memory_id TEXT NOT NULL,
    canonical_key TEXT,
    content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
    suppress_reextraction INTEGER NOT NULL DEFAULT 1 CHECK (suppress_reextraction IN (0,1)),
    deleted_at INTEGER NOT NULL CHECK (deleted_at >= 0),
    UNIQUE (user_id, id)
) STRICT;
CREATE INDEX deleted_tombstones_hash ON deleted_tombstones(user_id, content_sha256) WHERE suppress_reextraction = 1;
CREATE INDEX deleted_tombstones_key ON deleted_tombstones(user_id, canonical_key) WHERE suppress_reextraction = 1 AND canonical_key IS NOT NULL;

CREATE TABLE graph_entities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('person','event','project','time','knowledge','goal','organization','place')),
    canonical_name TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases_json) AND json_type(aliases_json) = 'array' AND json_array_length(aliases_json) <= 128),
    summary TEXT NOT NULL CHECK (length(summary) <= 8192),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, id),
    UNIQUE (user_id, entity_type, canonical_name)
) STRICT;

CREATE TABLE graph_edges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    src_entity_id TEXT NOT NULL,
    dst_entity_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    weight REAL NOT NULL CHECK (weight BETWEEN 0 AND 1),
    confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    evidence_memory_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('active','outdated')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, id),
    FOREIGN KEY (user_id, src_entity_id) REFERENCES graph_entities(user_id, id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, dst_entity_id) REFERENCES graph_entities(user_id, id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, evidence_memory_id) REFERENCES memories(user_id, id)
) STRICT;
CREATE INDEX graph_edges_outgoing ON graph_edges(user_id, src_entity_id, status, dst_entity_id);
CREATE INDEX graph_edges_incoming ON graph_edges(user_id, dst_entity_id, status, src_entity_id);
CREATE INDEX graph_edges_evidence ON graph_edges(user_id, evidence_memory_id) WHERE evidence_memory_id IS NOT NULL;

CREATE TABLE memory_entity_links (
    user_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    role TEXT NOT NULL,
    PRIMARY KEY (user_id, memory_id, entity_id, role),
    FOREIGN KEY (user_id, memory_id) REFERENCES memories(user_id, id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, entity_id) REFERENCES graph_entities(user_id, id) ON DELETE CASCADE
) STRICT;
-- The primary key covers traversal from memory to entity.
CREATE INDEX memory_entity_links_entity ON memory_entity_links(user_id, entity_id, memory_id, role);

CREATE TABLE consolidation_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    finished_at INTEGER CHECK (finished_at >= started_at),
    status TEXT NOT NULL CHECK (status IN ('running','completed','failed')),
    counts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(counts_json) AND json_type(counts_json) = 'object'),
    duration_ms INTEGER CHECK (duration_ms >= 0),
    UNIQUE (user_id, id)
) STRICT;

CREATE TABLE outbox_jobs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    job_type TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','completed','failed')),
    retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at >= 0),
    last_error TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, id)
) STRICT;
CREATE INDEX outbox_jobs_due ON outbox_jobs(status, next_attempt_at, id);

CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user','mcp_token','cron','system')),
    actor_id TEXT,
    action TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('info','warning','error')),
    resource_type TEXT NOT NULL,
    resource_id TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json) AND json_type(detail_json) = 'object'),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    UNIQUE (user_id, id)
) STRICT;
CREATE INDEX audit_logs_user_time ON audit_logs(user_id, created_at);

CREATE TABLE usage_ledger (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('openai','gemini','anthropic','deepseek','ollama','workers_ai','mock')),
    model_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
    output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
    cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    UNIQUE (user_id, id)
) STRICT;
CREATE INDEX usage_ledger_user_time ON usage_ledger(user_id, created_at);

CREATE TABLE spend_reservations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day_bucket TEXT NOT NULL,
    reserved_usd REAL NOT NULL CHECK (reserved_usd >= 0),
    settled_usd REAL CHECK (settled_usd >= 0),
    status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','settled','released')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (user_id, id)
) STRICT;
CREATE INDEX spend_reservations_user_day ON spend_reservations(user_id, day_bucket, status);

CREATE TABLE rate_limit_windows (
    bucket_key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL CHECK (window_start >= 0),
    count INTEGER NOT NULL CHECK (count >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;
