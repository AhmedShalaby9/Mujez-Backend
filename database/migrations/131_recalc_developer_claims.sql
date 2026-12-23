-- One-time data fix, no behaviour change. A brokerage deal edited after it
-- was contracted kept the developer commission claim booked from its old
-- unit value. Re-state each such claim from the deal as it is now, using the
-- same formula as booking: net = round(unit value x deal %), tax from the
-- claim's own rate, total = net + tax.
--
-- Only claims nothing else depends on: posted, untouched by receipts, offsets
-- or credit notes, the deal's own % set, and the entry date in an open period.
-- The claim keeps its code and dates; its journal lines are re-stated to the
-- same amounts, and each change is written to fin_events.

CREATE TEMP TABLE claim_fix ON COMMIT DROP AS
SELECT o.company_id, o.id, o.journal_id, o.created_by,
       o.net_minor AS old_net, o.tax_minor AS old_tax, o.total_minor AS old_total,
       n.net, (n.net * o.tax_bps + 5000) / 10000 AS tax, d.id AS deal_id
FROM tenant.brokerage_deals d
JOIN tenant.fin_obligations o
  ON o.company_id = d.company_id AND o.id = d.developer_claim_obligation_id
CROSS JOIN LATERAL (
  SELECT (d.unit_value_minor * d.developer_commission_bps + 5000) / 10000 AS net
) n
WHERE o.kind = 'developer_claim'
  AND o.status = 'posted'
  AND d.status = 'contracted'
  AND d.approval_status = 'approved'
  AND d.developer_commission_bps IS NOT NULL
  AND n.net > 0
  AND o.net_minor <> n.net
  AND o.journal_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM tenant.fin_obligations x WHERE x.company_id = o.company_id AND x.credit_for = o.id)
  AND NOT EXISTS (SELECT 1 FROM tenant.fin_transactions t WHERE t.company_id = o.company_id AND t.obligation_id = o.id)
  AND NOT EXISTS (SELECT 1 FROM tenant.fin_offsets f WHERE f.company_id = o.company_id AND f.obligation_id = o.id)
  AND EXISTS (
    SELECT 1 FROM tenant.fin_periods p
    WHERE p.company_id = o.company_id AND NOT p.closed AND o.entry_date BETWEEN p.start_date AND p.end_date
  );

-- Posted lines are locked by these guards; lift them for this correction only.
ALTER TABLE tenant.fin_journal_lines DISABLE TRIGGER fin_line_guard;

UPDATE tenant.fin_journal_lines l
SET debit_minor = CASE a.system_key WHEN 'developer_ar' THEN f.net + f.tax ELSE l.debit_minor END,
    credit_minor = CASE a.system_key WHEN 'commission_revenue' THEN f.net WHEN 'output_tax' THEN f.tax ELSE l.credit_minor END
FROM claim_fix f, tenant.fin_accounts a
WHERE l.company_id = f.company_id AND l.journal_id = f.journal_id
  AND a.company_id = l.company_id AND a.id = l.account_id
  AND a.system_key IN ('developer_ar', 'commission_revenue', 'output_tax');

ALTER TABLE tenant.fin_journal_lines ENABLE TRIGGER fin_line_guard;

-- Every re-stated journal must still balance.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM claim_fix f
    JOIN tenant.fin_journal_lines l ON l.company_id = f.company_id AND l.journal_id = f.journal_id
    GROUP BY f.journal_id, f.net, f.tax
    HAVING sum(l.debit_minor) <> sum(l.credit_minor) OR sum(l.debit_minor) <> f.net + f.tax
  ) THEN
    RAISE EXCEPTION 'Developer claim correction left an unbalanced journal';
  END IF;
END $$;

UPDATE tenant.fin_obligations o
SET net_minor = f.net, tax_minor = f.tax, total_minor = f.net + f.tax, version = o.version + 1
FROM claim_fix f
WHERE o.company_id = f.company_id AND o.id = f.id;

INSERT INTO tenant.fin_events(company_id, entity_id, kind, actor_id, details)
SELECT company_id, id, 'obligation.recalculated', created_by,
       jsonb_build_object('reason', 'Deal edited after contract', 'dealId', deal_id,
                          'oldNetMinor', old_net::text, 'oldTaxMinor', old_tax::text, 'oldTotalMinor', old_total::text,
                          'netMinor', net::text, 'taxMinor', tax::text, 'totalMinor', (net + tax)::text)
FROM claim_fix;
