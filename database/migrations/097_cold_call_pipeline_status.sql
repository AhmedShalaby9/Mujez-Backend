-- Cold calls never become leads now (the old "convert to lead" endpoint is
-- removed); instead a salesperson can mark one as a given brokerage pipeline
-- stage (starting with "potential") and see/move it on the Pipeline board
-- directly, without ever creating a tenant.leads row.
ALTER TABLE tenant.cold_calls ADD COLUMN pipeline_status text CHECK (pipeline_status IN ('new_lead','call_back','hot_case','low_budget','no_answer','non_potential','potential','resale','wrong_number','switched_off','whatsapp','closed_deal','closed_outside','eoi','reserved','meeting_scheduled','meeting_done'));
ALTER TABLE tenant.cold_calls ADD CONSTRAINT cold_calls_pipeline_not_a_lead CHECK (pipeline_status IS NULL OR lead_id IS NULL);
CREATE INDEX cold_calls_pipeline ON tenant.cold_calls(company_id, pipeline_status) WHERE pipeline_status IS NOT NULL;
ALTER TABLE tenant.cold_call_activities DROP CONSTRAINT cold_call_activities_kind_check;
ALTER TABLE tenant.cold_call_activities ADD CONSTRAINT cold_call_activities_kind_check CHECK (kind IN ('call','note','follow_up','assigned','unassigned','converted','pipeline_status'));
