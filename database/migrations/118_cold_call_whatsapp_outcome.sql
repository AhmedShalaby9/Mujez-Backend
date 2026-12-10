-- Cold calls: "WhatsApp" (reached on WhatsApp, e.g. international numbers) and
-- "Switched off" (offered by the app but missing here) as call outcomes.
ALTER TABLE tenant.cold_calls DROP CONSTRAINT cold_calls_outcome_check;
ALTER TABLE tenant.cold_calls ADD CONSTRAINT cold_calls_outcome_check
  CHECK (outcome IN ('answered','no_answer','whatsapp','busy','switched_off','wrong_number','not_interested','interested','callback'));
ALTER TABLE tenant.cold_call_activities DROP CONSTRAINT cold_call_activities_outcome_check;
ALTER TABLE tenant.cold_call_activities ADD CONSTRAINT cold_call_activities_outcome_check
  CHECK (outcome IN ('answered','no_answer','whatsapp','busy','switched_off','wrong_number','not_interested','interested','callback'));
