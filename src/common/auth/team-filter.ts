import type { PoolClient } from "pg";
import type { Principal } from "./access.js";
import { visibleUsers } from "./visibility.js";
import { holds } from "./sales-scope.js";
import { BROKERAGE_LADDER_ROLES } from "./company-roles.js";

/** Records owned by a sales team: its members and its team leader. Combined
 * with the caller's own visibility clause, so it only ever narrows a list. */
export function teamOwnerWhere(args: any[], teamId: string, column: string) {
  args.push(teamId);
  const n = "$" + args.length;
  return `${column} IN (SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND u.team_id=${n} UNION SELECT t.lead_user_id FROM tenant.teams t WHERE t.company_id=$1 AND t.id=${n} AND t.lead_user_id IS NOT NULL)`;
}

/** Records owned by the chosen people or anyone under them in the sales
 * hierarchy: a Team Leader brings their team, a Sales Manager the teams they
 * manage, a Sales Director their managers and those managers' teams, and the
 * Head of Sales everyone in sales. Anyone else is just themselves. The
 * caller choosing themselves ("Mine", "me") stays their own records. Combined
 * with the caller's own visibility clause, so it only ever narrows a list.
 * Expects $1 to be the company id. */
export function reachOwnerWhere(
  args: any[],
  ids: string[],
  column: string,
  selfId?: string,
) {
  const others = ids.filter((id) => id !== selfId);
  const self = ids.length !== others.length;
  if (!others.length) {
    args.push([selfId]);
    return `${column}=ANY($${args.length}::uuid[])`;
  }
  let mine = "";
  if (self) {
    args.push(selfId);
    mine = `${column}=$${args.length}::uuid OR `;
  }
  args.push(others);
  const n = "$" + args.length;
  const ladder = `ARRAY[${BROKERAGE_LADDER_ROLES.map((r) => `'${r}'`).join(",")}]`;
  return `(${mine}${column} IN (WITH sel AS (SELECT unnest(${n}::uuid[]) AS id),
    mgr AS (SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND u.deleted_at IS NULL AND u.director_user_id IN (SELECT id FROM sel)),
    tm AS (SELECT t.id,t.lead_user_id FROM tenant.teams t WHERE t.company_id=$1 AND (t.lead_user_id IN (SELECT id FROM sel) OR t.manager_user_id IN (SELECT id FROM sel UNION SELECT id FROM mgr)))
    SELECT id FROM sel UNION SELECT id FROM mgr UNION SELECT lead_user_id FROM tm WHERE lead_user_id IS NOT NULL
    UNION SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND u.team_id IN (SELECT id FROM tm)
    UNION SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND ${holds("u", ladder)}
      AND EXISTS(SELECT 1 FROM tenant.users h WHERE h.company_id=$1 AND h.id IN (SELECT id FROM sel) AND ${holds("h", "ARRAY['head_of_sales']")})))`;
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
