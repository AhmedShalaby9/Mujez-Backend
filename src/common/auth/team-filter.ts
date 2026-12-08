import type { PoolClient } from "pg";
import type { Principal } from "./access.js";
import { visibleUsers } from "./visibility.js";

/** Records owned by a sales team: its members and its team leader. Combined
 * with the caller's own visibility clause, so it only ever narrows a list. */
export function teamOwnerWhere(args: any[], teamId: string, column: string) {
  args.push(teamId);
  const n = "$" + args.length;
  return `${column} IN (SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND u.team_id=${n} UNION SELECT t.lead_user_id FROM tenant.teams t WHERE t.company_id=$1 AND t.id=${n} AND t.lead_user_id IS NOT NULL)`;
}

/** Teams a user can filter by: every team for company-wide access, otherwise
 * the teams whose leader or members they can see. */
export async function filterTeams(
  c: PoolClient,
  p: Principal,
  extraUserIds: string[] = [],
) {
  const ids = visibleUsers(p);
  return (
    await c.query(
      `SELECT t.id,t.name,lu.name AS "leadName" FROM tenant.teams t
       LEFT JOIN tenant.users lu ON lu.company_id=t.company_id AND lu.id=t.lead_user_id
       WHERE t.company_id=$1 AND ($2::uuid[] IS NULL OR t.lead_user_id=ANY($2::uuid[])
         OR EXISTS (SELECT 1 FROM tenant.users m WHERE m.company_id=t.company_id AND m.team_id=t.id AND m.id=ANY($2::uuid[])))
       ORDER BY t.name,t.id LIMIT 500`,
      [p.companyId, ids ? [...new Set([...ids, ...extraUserIds])] : null],
    )
  ).rows;
}
