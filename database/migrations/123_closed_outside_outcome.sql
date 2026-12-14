-- Cold calls: "Closed outside" (the client bought elsewhere) as a closing call
-- outcome, beside "Not interested" and "Wrong number".
ALTER TABLE tenant.cold_calls DROP CONSTRAINT cold_calls_outcome_check;
ALTER TABLE tenant.cold_calls ADD CONSTRAINT cold_calls_outcome_check
  CHECK (outcome IN ('answered','no_answer','whatsapp','busy','switched_off','wrong_number','not_interested','closed_outside','interested','callback'));
ALTER TABLE tenant.cold_call_activities DROP CONSTRAINT cold_call_activities_outcome_check;
ALTER TABLE tenant.cold_call_activities ADD CONSTRAINT cold_call_activities_outcome_check
  CHECK (outcome IN ('answered','no_answer','whatsapp','busy','switched_off','wrong_number','not_interested','closed_outside','interested','callback'));
