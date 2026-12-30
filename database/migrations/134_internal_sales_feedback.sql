-- Internal sales: what happened on each lead (feedback, calls, stage moves, assignments, bookings).
CREATE TABLE platform.sales_lead_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL REFERENCES platform.sales_leads(id),
  kind text NOT NULL CHECK (kind IN ('created','comment','call','whatsapp','meeting','stage','assign','scheduled')),
  note text CHECK (length(note) <= 2000),
  details jsonb NOT NULL DEFAULT '{}',
  actor_user_id uuid REFERENCES platform.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX sales_lead_event_timeline ON platform.sales_lead_events(lead_id,created_at DESC);
-- Existing leads start their timeline with when they were added.
INSERT INTO platform.sales_lead_events(lead_id,kind,details,actor_user_id,created_at)
SELECT id,'created',jsonb_build_object('source',source),created_by,created_at FROM platform.sales_leads;
GRANT SELECT,INSERT ON platform.sales_lead_events TO mujez_platform;
