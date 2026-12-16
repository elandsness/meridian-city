-- FR-5.1/FR-5.2: industry scoping for the multi-industry runtime.
-- ${industryid} is a Flyway placeholder resolved from the INDUSTRY_ID env var (Helm injects
-- .Values.industry.id); existing rows are backfilled with the install-time industry.

ALTER TABLE workflow.service_requests ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE workflow.work_orders ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE workflow.incidents ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE workflow.assets ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';

-- FR-5.2: existing indexes rebuilt with industry_id first.
DROP INDEX IF EXISTS workflow.idx_service_requests_status;
CREATE INDEX idx_service_requests_status ON workflow.service_requests (industry_id, status);
DROP INDEX IF EXISTS workflow.idx_service_requests_lifecycle;
CREATE INDEX idx_service_requests_lifecycle ON workflow.service_requests (industry_id, lifecycle_stage, next_transition_at);
DROP INDEX IF EXISTS workflow.idx_work_orders_status;
CREATE INDEX idx_work_orders_status ON workflow.work_orders (industry_id, status);
DROP INDEX IF EXISTS workflow.idx_work_orders_request;
CREATE INDEX idx_work_orders_request ON workflow.work_orders (industry_id, request_id);
DROP INDEX IF EXISTS workflow.idx_incidents_status;
CREATE INDEX idx_incidents_status ON workflow.incidents (industry_id, status);
DROP INDEX IF EXISTS workflow.idx_assets_type;
CREATE INDEX idx_assets_type ON workflow.assets (industry_id, asset_type);
DROP INDEX IF EXISTS workflow.idx_assets_zone;
CREATE INDEX idx_assets_zone ON workflow.assets (industry_id, zone_id);
