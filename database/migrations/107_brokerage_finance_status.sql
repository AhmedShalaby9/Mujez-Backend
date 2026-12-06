-- Brokerage deals and finance: record why a developer claim or a commission
-- was not posted (instead of failing silently), and mark finance reversed
-- when an approved contract is cancelled.
ALTER TABLE tenant.brokerage_deals
 ADD COLUMN finance_note text,
 ADD COLUMN finance_reversed_at timestamptz;
ALTER TABLE tenant.deal_commission_entries
 ADD COLUMN finance_note text,
 ADD COLUMN reversed_at timestamptz;
GRANT UPDATE (finance_note, reversed_at) ON tenant.deal_commission_entries TO mujez_tenant;
-- The finance bookkeeping columns are not a change to the contract.
CREATE OR REPLACE FUNCTION tenant.stamp_brokerage_contract() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  -- Bookkeeping columns whose change is not a change to the contract.
  ignored text[] := ARRAY['contracted_at','contract_modified_at','updated_at','developer_claim_obligation_id','finance_note','finance_reversed_at'];
BEGIN
  IF TG_OP='UPDATE' THEN
    NEW.contracted_at := OLD.contracted_at;
    NEW.contract_modified_at := OLD.contract_modified_at;
    IF OLD.contracted_at IS NOT NULL AND (to_jsonb(NEW)-ignored) IS DISTINCT FROM (to_jsonb(OLD)-ignored) THEN
      NEW.contract_modified_at := now();
    END IF;
  END IF;
  IF NEW.contracted_at IS NULL AND NEW.status='contracted' AND NEW.approval_status='approved' THEN
    NEW.contracted_at := coalesce(NEW.approved_at,now());
  END IF;
  RETURN NEW;
END $$;
