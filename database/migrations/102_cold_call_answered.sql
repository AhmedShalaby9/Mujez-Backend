-- Cold calls: an "answered" call outcome, for when the contact picked up and
-- the agent records what they said (the comment is required for it).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, con.conname
    FROM pg_constraint con
    WHERE con.contype = 'c'
      AND con.conrelid IN ('tenant.cold_calls'::regclass, 'tenant.cold_call_activities'::regclass)
      AND pg_get_constraintdef(con.oid) LIKE '%no_answer%'
      AND pg_get_constraintdef(con.oid) LIKE '%callback%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;
ALTER TABLE tenant.cold_calls ADD CONSTRAINT cold_calls_outcome_check
  CHECK (outcome IN ('answered','no_answer','busy','wrong_number','not_interested','interested','callback'));
ALTER TABLE tenant.cold_call_activities ADD CONSTRAINT cold_call_activities_outcome_check
  CHECK (outcome IN ('answered','no_answer','busy','wrong_number','not_interested','interested','callback'));
