-- A deal can be started from a cold call on the Pipeline: the cold call is
-- silently turned into a lead first. These columns keep that origin so the
-- conversion can be counted later.
ALTER TABLE tenant.leads ADD COLUMN was_cold_call boolean NOT NULL DEFAULT false;
ALTER TABLE tenant.leads ADD COLUMN from_cold_call_id uuid;
ALTER TABLE tenant.leads ADD COLUMN converted_from_cold_call_at timestamptz;
ALTER TABLE tenant.leads ADD CONSTRAINT leads_from_cold_call_fk FOREIGN KEY (company_id, from_cold_call_id) REFERENCES tenant.cold_calls(company_id, id);
CREATE INDEX leads_was_cold_call ON tenant.leads(company_id) WHERE was_cold_call;
-- The conversion is silent: the new lead's own "created" notifications are
-- removed in the same transaction.
GRANT DELETE ON tenant.notifications TO mujez_tenant;
