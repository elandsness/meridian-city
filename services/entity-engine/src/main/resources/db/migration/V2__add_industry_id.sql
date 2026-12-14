-- FR-5.1/FR-5.2: industry scoping for the multi-industry runtime.
-- ${industryid} is a Flyway placeholder resolved from the INDUSTRY_ID env var (Helm injects
-- .Values.industry.id); existing rows are backfilled with the install-time industry.

ALTER TABLE entities.entity ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE entities.entity_event ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';

-- FR-5.2: existing indexes rebuilt with industry_id first.
DROP INDEX IF EXISTS entities.idx_entity_type_state_next;
CREATE INDEX idx_entity_type_state_next ON entities.entity (industry_id, entity_type, state, next_transition_at);
DROP INDEX IF EXISTS entities.idx_entity_type_next;
CREATE INDEX idx_entity_type_next ON entities.entity (industry_id, entity_type, next_transition_at) WHERE next_transition_at IS NOT NULL;
DROP INDEX IF EXISTS entities.idx_entity_owner;
CREATE INDEX idx_entity_owner ON entities.entity (industry_id, owner_id) WHERE owner_id IS NOT NULL;
DROP INDEX IF EXISTS entities.idx_entity_event_entity;
CREATE INDEX idx_entity_event_entity ON entities.entity_event (industry_id, entity_id, occurred_at);
DROP INDEX IF EXISTS entities.idx_entity_event_type_time;
CREATE INDEX idx_entity_event_type_time ON entities.entity_event (industry_id, entity_type, event_type, occurred_at);
