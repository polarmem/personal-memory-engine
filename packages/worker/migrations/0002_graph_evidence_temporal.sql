ALTER TABLE graph_edges ADD COLUMN review_status TEXT NOT NULL DEFAULT 'unreviewed'
  CHECK (review_status IN ('unreviewed','pending_confirmation','confirmed','rejected'));
ALTER TABLE graph_edges ADD COLUMN valid_from INTEGER CHECK (valid_from >= 0);
ALTER TABLE graph_edges ADD COLUMN valid_until INTEGER
  CHECK (valid_until >= 0 AND (valid_from IS NULL OR valid_from <= valid_until));
ALTER TABLE graph_edges ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

UPDATE graph_edges SET status='outdated'
WHERE status='active' AND evidence_memory_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM memories m WHERE m.user_id=graph_edges.user_id
  AND m.id=graph_edges.evidence_memory_id AND m.status='active'
  AND m.review_status IN ('unreviewed','confirmed')
);

WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY user_id,src_entity_id,dst_entity_id,relation_type
    ORDER BY (evidence_memory_id IS NOT NULL) DESC, updated_at DESC, id ASC
  ) AS rn
  FROM graph_edges WHERE status='active'
)
UPDATE graph_edges SET status='outdated'
WHERE id IN (SELECT id FROM ranked WHERE rn>1);

CREATE UNIQUE INDEX graph_edges_one_live
  ON graph_edges(user_id,src_entity_id,dst_entity_id,relation_type)
  WHERE status='active' AND review_status IN ('unreviewed','confirmed');

CREATE TABLE graph_edge_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  edge_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('assert','end')),
  evidence_id TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE(user_id,edge_id,event_type,evidence_id),
  FOREIGN KEY(user_id,edge_id)
    REFERENCES graph_edges(user_id,id) ON DELETE CASCADE,
  FOREIGN KEY(user_id,evidence_id)
    REFERENCES memory_evidence(user_id,id) ON DELETE CASCADE
) STRICT;

CREATE INDEX graph_edge_events_timeline
  ON graph_edge_events(user_id,edge_id,created_at,id);
CREATE INDEX graph_edge_events_evidence
  ON graph_edge_events(user_id,evidence_id);
CREATE UNIQUE INDEX graph_edge_events_one_end
  ON graph_edge_events(user_id,edge_id) WHERE event_type='end';

CREATE TABLE graph_entity_names (
  user_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL CHECK (
    length(normalized_name)>0 AND normalized_name=lower(trim(display_name))
  ),
  name_kind TEXT NOT NULL CHECK (name_kind IN ('canonical','alias')),
  PRIMARY KEY(user_id,normalized_name,entity_id),
  FOREIGN KEY(user_id,entity_id)
    REFERENCES graph_entities(user_id,id) ON DELETE CASCADE
) STRICT;

CREATE INDEX graph_entity_names_entity ON graph_entity_names(user_id,entity_id);

INSERT INTO graph_entity_names(user_id,entity_id,display_name,normalized_name,name_kind)
SELECT user_id,id,canonical_name,lower(trim(canonical_name)),'canonical'
FROM graph_entities WHERE length(trim(canonical_name))>0;

INSERT OR IGNORE INTO graph_entity_names(user_id,entity_id,display_name,normalized_name,name_kind)
SELECT e.user_id,e.id,j.value,lower(trim(j.value)),'alias'
FROM graph_entities e JOIN json_each(e.aliases_json) j
WHERE j.type='text' AND length(trim(j.value))>0
ORDER BY e.user_id,e.id,CAST(j.key AS INTEGER);
