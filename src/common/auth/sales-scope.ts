import type { PoolClient } from "pg";

/** Anyone who sits at or above these ranks is never "below" a leader. */
const ABOVE_MANAGER = ["head_of_sales", "sales_director", "sales_admin"];

export const holds = (user: string, param: string) =>
  `EXISTS(SELECT 1 FROM tenant.roles r WHERE r.company_id=${user}.company_id AND r.key=ANY(${param}::text[]) AND (r.id=${user}.role_id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles a WHERE a.company_id=${user}.company_id AND a.user_id=${user}.id AND a.role_id=r.id)))`;

export interface SalesScope {
  scope: "own" | "team" | "company";
  teamUserIds?: string[];
}

/** A brokerage user's reach from the sales hierarchy. A Team Leader sees their
 * team, a Sales Manager their teams, a Sales Director their managers' teams.
 * The Head of Sales and Sales Admin keep the whole company, and so does a
 * manager or director who has not been linked to anyone yet. */
export async function salesScope(
  c: PoolClient,
  companyId: string,
  userId: string,
  roles: readonly string[],
  fallback: SalesScope["scope"],
): Promise<SalesScope> {
  const has = (role: string) => roles.includes(role);
  if (has("head_of_sales") || has("sales_admin")) return { scope: fallback };
  const director = has("sales_director"),
    manager = director || has("sales_manager"),
    leader = has("team_leader");
  if (!manager && !leader) return { scope: fallback };
  const managers: string[] = director
    ? (
        await c.query(
          `SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND u.director_user_id=$2 AND u.deleted_at IS NULL AND ${holds("u", "$3")}`,
          [companyId, userId, ["sales_manager"]],
        )
      ).rows.map((r: { id: string }) => r.id)
    : [];
  const managed: string[] = manager
    ? (
        await c.query(
          "SELECT id FROM tenant.teams WHERE company_id=$1 AND manager_user_id=ANY($2::uuid[])",
          [companyId, [userId, ...managers]],
        )
      ).rows.map((r: { id: string }) => r.id)
    : [];
  // Not linked yet: a manager or director keeps the access they had.
  if (manager && !managers.length && !managed.length)
    return { scope: fallback };
  const led: string[] = leader
    ? (
        await c.query(
          "SELECT id FROM tenant.teams WHERE company_id=$1 AND lead_user_id=$2",
          [companyId, userId],
        )
      ).rows.map((r: { id: string }) => r.id)
    : [];
  const teams = [...new Set([...managed, ...led])];
  if (!manager && !teams.length) return { scope: fallback };
  const excluded = manager
    ? ABOVE_MANAGER
    : [...ABOVE_MANAGER, "sales_manager"];
  const members: string[] = teams.length
    ? (
        await c.query(
          `SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND (u.team_id=ANY($2::uuid[]) OR u.id IN(SELECT lead_user_id FROM tenant.teams WHERE company_id=$1 AND id=ANY($2::uuid[]))) AND NOT ${holds("u", "$3")}`,
          [companyId, teams, excluded],
        )
      ).rows.map((r: { id: string }) => r.id)
    : [];
  return {
    scope: "team",
    teamUserIds: [...new Set([userId, ...managers, ...members])],
  };
}
