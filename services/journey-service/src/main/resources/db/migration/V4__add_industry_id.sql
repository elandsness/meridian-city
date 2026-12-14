-- FR-5.1/FR-5.2: industry scoping for the multi-industry runtime.
-- ${industryid} is a Flyway placeholder resolved from the INDUSTRY_ID env var (Helm injects
-- .Values.industry.id); existing rows are backfilled with the install-time industry.

ALTER TABLE journey.journeys ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE journey.journey_stages ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE journey.journey_configs ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';

-- FR-5.4: two industries can use the same entity_type name, so the V1 unique on
-- journey_configs.entity_type becomes a composite (industry_id, entity_type).
ALTER TABLE journey.journey_configs DROP CONSTRAINT IF EXISTS journey_configs_entity_type_key;
ALTER TABLE journey.journey_configs ADD CONSTRAINT journey_configs_industry_entity_type_key UNIQUE (industry_id, entity_type);

-- FR-5.2: existing indexes rebuilt with industry_id first.
DROP INDEX IF EXISTS journey.idx_journeys_entity;
CREATE INDEX idx_journeys_entity ON journey.journeys (industry_id, entity_type);
DROP INDEX IF EXISTS journey.idx_journeys_status;
CREATE INDEX idx_journeys_status ON journey.journeys (industry_id, status);
DROP INDEX IF EXISTS journey.idx_journeys_lifecycle;
CREATE INDEX idx_journeys_lifecycle ON journey.journeys (industry_id, next_transition_at) WHERE next_transition_at IS NOT NULL;
DROP INDEX IF EXISTS journey.idx_journey_stages_journey;
CREATE INDEX idx_journey_stages_journey ON journey.journey_stages (industry_id, journey_id);
