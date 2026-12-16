-- FR-5.1/FR-5.2: industry scoping for the multi-industry runtime.
-- ${industryid} is a Flyway placeholder resolved from the INDUSTRY_ID env var (Helm injects
-- .Values.industry.id); existing rows are backfilled with the install-time industry.

ALTER TABLE transaction.orders ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE transaction.cart_items ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE transaction.carts ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE transaction.order_items ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE transaction.bills ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';
ALTER TABLE transaction.payments ADD COLUMN IF NOT EXISTS industry_id VARCHAR(64) NOT NULL DEFAULT '${industryid}';

-- FR-5.2: existing indexes rebuilt with industry_id first.
DROP INDEX IF EXISTS transaction.idx_orders_identity;
CREATE INDEX idx_orders_identity ON transaction.orders (industry_id, identity_id);
DROP INDEX IF EXISTS transaction.idx_orders_status;
CREATE INDEX idx_orders_status ON transaction.orders (industry_id, status);
DROP INDEX IF EXISTS transaction.idx_orders_lifecycle;
CREATE INDEX idx_orders_lifecycle ON transaction.orders (industry_id, next_transition_at) WHERE status <> 'delivered';
DROP INDEX IF EXISTS transaction.idx_cart_items_cart;
CREATE INDEX idx_cart_items_cart ON transaction.cart_items (industry_id, cart_id);
DROP INDEX IF EXISTS transaction.idx_carts_identity;
CREATE INDEX idx_carts_identity ON transaction.carts (industry_id, identity_id, status);
DROP INDEX IF EXISTS transaction.idx_order_items_order;
CREATE INDEX idx_order_items_order ON transaction.order_items (industry_id, order_id);
DROP INDEX IF EXISTS transaction.idx_bills_identity;
CREATE INDEX idx_bills_identity ON transaction.bills (industry_id, identity_id);
DROP INDEX IF EXISTS transaction.idx_bills_status;
CREATE INDEX idx_bills_status ON transaction.bills (industry_id, status);
DROP INDEX IF EXISTS transaction.idx_payments_bill;
CREATE INDEX idx_payments_bill ON transaction.payments (industry_id, bill_id);
