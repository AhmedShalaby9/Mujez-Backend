-- Internal sales stages (Mujez's own leads only; company CRM stages are untouched).
-- Demo stages become meetings; the closed-out outcomes get their own stages.
ALTER TABLE platform.sales_leads DROP CONSTRAINT sales_leads_stage_check;
UPDATE platform.sales_leads SET stage='online_meeting' WHERE stage IN ('demo_scheduled','demo_done');
ALTER TABLE platform.sales_leads ADD CONSTRAINT sales_leads_stage_check CHECK (stage IN ('new','contacted','callback','no_answer','online_meeting','offline_meeting','proposal','won','lost','not_interested','needs_other_system','low_budget'));
