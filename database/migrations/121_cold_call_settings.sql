-- Per company: whether marking a cold call as Potential needs the
-- salesperson's comment (saved with the change on the cold call's history).
CREATE TABLE tenant.cold_call_settings (
 company_id uuid PRIMARY KEY REFERENCES platform.companies(id),
 potential_comment_required boolean NOT NULL DEFAULT false,
 version integer NOT NULL DEFAULT 1,
 updated_by uuid,
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tenant.cold_call_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.cold_call_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.cold_call_settings TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON tenant.cold_call_settings TO mujez_tenant;
