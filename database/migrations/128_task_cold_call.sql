-- A task can be about a cold call instead of a lead. When the cold call
-- becomes a lead, its tasks move to that lead.
ALTER TABLE tenant.tasks ADD COLUMN cold_call_id uuid;
ALTER TABLE tenant.tasks ADD CONSTRAINT tasks_cold_call_fk FOREIGN KEY (company_id, cold_call_id) REFERENCES tenant.cold_calls(company_id, id);
ALTER TABLE tenant.tasks ADD CONSTRAINT task_lead_or_cold_call CHECK (cold_call_id IS NULL OR (lead_id IS NULL AND office_client_id IS NULL));
CREATE INDEX tasks_cold_call ON tenant.tasks(company_id, cold_call_id, status, due_date) WHERE cold_call_id IS NOT NULL;
