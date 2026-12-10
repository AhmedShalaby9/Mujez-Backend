-- Per company: whether staff must check out. When it is off, staff only check
-- in; the next check-in closes the previous day at its shift end, marked as
-- automatic (check_out_auto), and no "missing check-out" is reported.
CREATE TABLE tenant.attendance_settings (
 company_id uuid PRIMARY KEY REFERENCES platform.companies(id),
 checkout_required boolean NOT NULL DEFAULT true,
 version integer NOT NULL DEFAULT 1,
 updated_by uuid,
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tenant.attendance_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.attendance_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.attendance_settings TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON tenant.attendance_settings TO mujez_tenant;
ALTER TABLE tenant.attendance_records ADD COLUMN check_out_auto boolean NOT NULL DEFAULT false;
