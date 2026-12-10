-- A company may have more than one authenticated company administrator.
-- Login is already account-scoped; the old company_id uniqueness prevented a
-- second admin account from being provisioned.
ALTER TABLE platform.company_owner_accounts
  DROP CONSTRAINT IF EXISTS company_owner_accounts_company_id_key;
