-- Cold calls go back to the manager who handed them out (instead of the
-- unassigned pool) when their period ends or the salesperson marks them Not
-- interested. A Not interested one starts clean for its next salesperson:
-- activity up to history_from is shown to managers only.
ALTER TABLE tenant.cold_calls
  ADD COLUMN IF NOT EXISTS distributed_by uuid,
  ADD COLUMN IF NOT EXISTS returned_at timestamptz,
  ADD COLUMN IF NOT EXISTS history_from timestamptz;

-- Who handed out each assigned contact: the latest assignment by a manager
-- (the company admin or a Sales Admin; a team leader only passes contacts on),
-- else whoever uploaded it.
UPDATE tenant.cold_calls cc SET distributed_by = coalesce(a.actor_id, cc.created_by)
FROM tenant.cold_calls x
LEFT JOIN LATERAL (
  SELECT ac.actor_id FROM tenant.cold_call_activities ac
  JOIN tenant.users m ON m.company_id = ac.company_id AND m.id = ac.actor_id
  WHERE ac.company_id = x.company_id AND ac.cold_call_id = x.id AND ac.kind = 'assigned'
    AND (m.identity_pool = 'company_admin' OR EXISTS (
      SELECT 1 FROM tenant.roles r WHERE r.company_id = m.company_id AND r.key = 'sales_admin'
        AND (r.id = m.role_id OR EXISTS (SELECT 1 FROM tenant.user_additional_roles ar
          WHERE ar.company_id = m.company_id AND ar.user_id = m.id AND ar.role_id = r.id))))
  ORDER BY ac.created_at DESC, ac.id DESC LIMIT 1
) a ON true
WHERE cc.company_id = x.company_id AND cc.id = x.id
  AND cc.owner_user_id IS NOT NULL AND cc.distributed_by IS NULL;

CREATE INDEX IF NOT EXISTS cold_calls_returned
  ON tenant.cold_calls(company_id, owner_user_id) WHERE returned_at IS NOT NULL;
