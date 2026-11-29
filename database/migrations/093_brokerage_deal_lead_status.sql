-- A brokerage lead follows its deals: EOI, reservation, then closed once a
-- contract is approved. The status from before the first deal is kept so it can
-- be restored if every deal falls through.
ALTER TABLE tenant.leads ADD COLUMN pre_deal_status text;
ALTER TABLE tenant.leads ADD COLUMN pre_deal_stage text;
ALTER TABLE tenant.leads DROP CONSTRAINT leads_brokerage_status_check;
ALTER TABLE tenant.leads ADD CONSTRAINT leads_brokerage_status_check CHECK (
  brokerage_status IS NULL OR brokerage_status IN (
    'new_lead','call_back','hot_case','low_budget','no_answer','non_potential',
    'potential','resale','wrong_number','switched_off','whatsapp','closed_deal',
    'closed_outside','eoi','reserved','meeting_scheduled','meeting_done'
  )
);

-- Apply the same rules to existing deals. The migration owner must see every
-- company's rows, so forced RLS is lifted for this transaction only.
ALTER TABLE tenant.leads NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.lead_activities NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.brokerage_deals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.brokerage_deal_events NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE deal_lead_target ON COMMIT DROP AS
  SELECT d.company_id,d.lead_id,
    max(CASE coalesce(
          CASE WHEN d.status='cancelled' THEN 'cancelled' WHEN d.approval_status='approved' THEN d.status END,
          (SELECT e.snapshot->>'status' FROM tenant.brokerage_deal_events e WHERE e.company_id=d.company_id AND e.deal_id=d.id AND e.snapshot->>'approvalStatus'='approved' AND e.snapshot->>'leadId'=d.lead_id::text ORDER BY e.created_at DESC,e.version DESC LIMIT 1))
        WHEN 'contracted' THEN 3 WHEN 'reservation' THEN 2 WHEN 'eoi' THEN 1 END) AS level
  FROM tenant.brokerage_deals d GROUP BY d.company_id,d.lead_id;
INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,details)
  SELECT l.company_id,l.id,NULL,'lead.status_changed',jsonb_build_object('from',coalesce(l.brokerage_status,'new_lead'),'to',(ARRAY['eoi','reserved','closed_deal'])[t.level],'reason','Updated from the deal')
  FROM deal_lead_target t JOIN tenant.leads l ON l.company_id=t.company_id AND l.id=t.lead_id
  WHERE t.level IS NOT NULL AND l.brokerage_status IS DISTINCT FROM (ARRAY['eoi','reserved','closed_deal'])[t.level];
UPDATE tenant.leads l SET
  pre_deal_status=CASE WHEN l.brokerage_status='closed_deal' THEN 'potential' ELSE coalesce(l.brokerage_status,'new_lead') END,
  pre_deal_stage=CASE WHEN l.stage='won' THEN 'qualified' ELSE l.stage END,
  brokerage_status=(ARRAY['eoi','reserved','closed_deal'])[t.level],
  stage=CASE WHEN t.level=3 THEN 'won' ELSE l.stage END,
  stage_changed_at=CASE WHEN t.level=3 AND l.stage<>'won' THEN now() ELSE l.stage_changed_at END,
  version=l.version+1,updated_at=now()
  FROM deal_lead_target t WHERE t.level IS NOT NULL AND l.company_id=t.company_id AND l.id=t.lead_id;
ALTER TABLE tenant.leads FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.lead_activities FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.brokerage_deals FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.brokerage_deal_events FORCE ROW LEVEL SECURITY;
