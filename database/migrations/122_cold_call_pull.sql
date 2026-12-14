-- Per company: team members pull a batch of cold calls from their Team
-- Leader's queue themselves, and only pull again once every call in their
-- last batch has a logged call. Off by default.
ALTER TABLE tenant.cold_call_settings
  ADD COLUMN pull_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN pull_batch_size integer NOT NULL DEFAULT 40 CHECK (pull_batch_size BETWEEN 1 AND 500);
-- Each pull: who took which cold calls from whose queue.
CREATE TABLE tenant.cold_call_pulls (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES platform.companies(id),
 user_id uuid NOT NULL,
 leader_user_id uuid NOT NULL,
 cold_call_ids uuid[] NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cold_call_pulls_latest ON tenant.cold_call_pulls(company_id,user_id,created_at DESC);
ALTER TABLE tenant.cold_call_pulls ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.cold_call_pulls FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.cold_call_pulls TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT ON tenant.cold_call_pulls TO mujez_tenant;
