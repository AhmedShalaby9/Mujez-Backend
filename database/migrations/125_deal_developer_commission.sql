-- The developer's commission on a brokerage deal, in basis points (2.5% = 250).
-- The company admin or a Sales Admin enters it to approve a contract;
-- Finance books the developer's claim from it.
ALTER TABLE tenant.brokerage_deals ADD COLUMN developer_commission_bps integer CHECK (developer_commission_bps BETWEEN 1 AND 10000);
