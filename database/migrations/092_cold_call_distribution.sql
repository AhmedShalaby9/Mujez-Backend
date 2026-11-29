-- Cold calls can wait unassigned, and a distribution can hand them to a
-- salesperson for a limited period.
ALTER TABLE tenant.cold_calls ALTER COLUMN owner_user_id DROP NOT NULL;
ALTER TABLE tenant.cold_calls ADD COLUMN assignment_expires_at timestamptz;
ALTER TABLE tenant.cold_calls ADD CONSTRAINT cold_calls_expiry_owner CHECK (assignment_expires_at IS NULL OR owner_user_id IS NOT NULL);
CREATE INDEX cold_calls_expiring ON tenant.cold_calls(company_id,assignment_expires_at) WHERE assignment_expires_at IS NOT NULL;
CREATE INDEX cold_calls_unassigned ON tenant.cold_calls(company_id,source) WHERE owner_user_id IS NULL;
-- Releases made by the system have no actor.
ALTER TABLE tenant.cold_call_activities ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE tenant.cold_call_activities DROP CONSTRAINT cold_call_activities_kind_check;
ALTER TABLE tenant.cold_call_activities ADD CONSTRAINT cold_call_activities_kind_check CHECK (kind IN ('call','note','follow_up','assigned','unassigned','converted'));
