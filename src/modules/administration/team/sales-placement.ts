import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { BROKERAGE_LADDER_ROLES } from "../../../common/auth/company-roles.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import type { SalesPlacement } from "./team.dto.js";

/** Ranks that sit inside a team as members rather than above it. */
const MEMBER_RANKS: readonly string[] = BROKERAGE_LADDER_ROLES.filter(
  (r) => !["sales_manager", "sales_director", "head_of_sales"].includes(r),
);

/** Ids of active or invited users holding a role, primary or additional. */
export async function usersWithRole(
  c: PoolClient,
  companyId: string,
  role: string,
): Promise<Set<string>> {
  const r = await c.query(
    `SELECT u.id FROM tenant.users u WHERE u.company_id=$1 AND u.deleted_at IS NULL AND u.status IN ('active','invited')
     AND EXISTS(SELECT 1 FROM tenant.roles r WHERE r.company_id=u.company_id AND r.key=$2 AND (r.id=u.role_id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles a WHERE a.company_id=u.company_id AND a.user_id=u.id AND a.role_id=r.id)))`,
    [companyId, role],
  );
  return new Set(r.rows.map((x: { id: string }) => x.id));
}

/** Check a placement against the roles someone will hold, before anything is
 * written, so an invalid choice never leaves a half-created account. */
export async function validatePlacement(
  c: PoolClient,
  companyId: string,
  roles: readonly string[],
  placement: SalesPlacement,
  userId: string | null,
) {
  const bad = (message: string) => new BadRequestException(message);
  const has = (role: string) => roles.includes(role);
  if (placement.leadsTeamId || placement.newTeamName) {
    if (!has("team_leader"))
      throw bad("Only a Team Leader can be given a team to lead.");
    if (placement.leadsTeamId && placement.newTeamName)
      throw bad("Choose an existing team or a new one, not both.");
  }
  if (placement.teamId && !roles.some((r) => MEMBER_RANKS.includes(r)))
    throw bad("Only sales ranks belong to a team.");
  if (placement.teamId && (placement.leadsTeamId || placement.newTeamName))
    throw bad("A team leader belongs to the team they lead.");
  if (
    (placement.managedTeamIds?.length || placement.directorUserId) &&
    !has("sales_manager")
  )
    throw bad("Only a Sales Manager manages teams and reports to a director.");
  if (placement.managerUserIds?.length && !has("sales_director"))
    throw bad("Only a Sales Director has managers under them.");
  const teamIds = [
    ...new Set(
      [
        placement.teamId,
        placement.leadsTeamId,
        ...(placement.managedTeamIds ?? []),
      ].filter((x): x is string => !!x),
    ),
  ];
  if (teamIds.length) {
    const found = await c.query(
      "SELECT id FROM tenant.teams WHERE company_id=$1 AND id=ANY($2::uuid[])",
      [companyId, teamIds],
    );
    if (found.rows.length !== teamIds.length)
      throw bad("Choose a team from this company.");
  }
  if (
    placement.newTeamName &&
    (
      await c.query(
        "SELECT 1 FROM tenant.teams WHERE company_id=$1 AND lower(name)=lower($2)",
        [companyId, placement.newTeamName],
      )
    ).rowCount
  )
    throw new ConflictException("A team with this name already exists.");
  if (placement.directorUserId) {
    const directors = await usersWithRole(c, companyId, "sales_director");
    if (
      !directors.has(placement.directorUserId) ||
      placement.directorUserId === userId
    )
      throw bad("Choose a Sales Director from this company.");
  }
  if (placement.managerUserIds?.length) {
    const managers = await usersWithRole(c, companyId, "sales_manager");
    if (
      placement.managerUserIds.some((id) => !managers.has(id) || id === userId)
    )
      throw bad("Choose Sales Managers from this company.");
  }
}

export async function leadsATeam(
  c: PoolClient,
  companyId: string,
  userId: string,
) {
  return !!(
    await c.query(
      "SELECT 1 FROM tenant.teams WHERE company_id=$1 AND lead_user_id=$2",
      [companyId, userId],
    )
  ).rowCount;
}

/** Write a validated placement. The caller holds the company team lock. */
export async function applyPlacement(
  c: PoolClient,
  p: Principal,
  userId: string,
  placement: SalesPlacement,
) {
  const company = p.companyId!;
  if (placement.leadsTeamId || placement.newTeamName) {
    const current = (
      await c.query(
        "SELECT id FROM tenant.teams WHERE company_id=$1 AND lead_user_id=$2",
        [company, userId],
      )
    ).rows[0];
    if (current && current.id !== placement.leadsTeamId)
      throw new ConflictException(
        "This employee already leads another team. Give that team a new leader first.",
      );
    const teamId: string = placement.newTeamName
      ? (
          await c.query(
            "INSERT INTO tenant.teams(company_id,name,lead_user_id,created_by,updated_by) VALUES($1,$2,$3,$4,$4) RETURNING id",
            [company, placement.newTeamName, userId, p.id],
          )
        ).rows[0].id
      : placement.leadsTeamId!;
    await c.query(
      "UPDATE tenant.teams SET lead_user_id=$3,version=version+1,updated_at=now(),updated_by=$4 WHERE company_id=$1 AND id=$2 AND lead_user_id IS DISTINCT FROM $3",
      [company, teamId, userId, p.id],
    );
    await c.query(
      "UPDATE tenant.users SET team_id=$3,updated_at=now(),updated_by=$4 WHERE company_id=$1 AND id=$2",
      [company, userId, teamId, p.id],
    );
  } else if (placement.teamId !== undefined) {
    const led = (
      await c.query(
        "SELECT id FROM tenant.teams WHERE company_id=$1 AND lead_user_id=$2",
        [company, userId],
      )
    ).rows[0];
    if (led && led.id !== placement.teamId)
      throw new ConflictException("A team leader stays in the team they lead.");
    await c.query(
      "UPDATE tenant.users SET team_id=$3,updated_at=now(),updated_by=$4 WHERE company_id=$1 AND id=$2",
      [company, userId, placement.teamId, p.id],
    );
  }
  if (placement.managedTeamIds !== undefined)
    await c.query(
      `UPDATE tenant.teams SET manager_user_id=CASE WHEN id=ANY($3::uuid[]) THEN $2::uuid ELSE NULL END,version=version+1,updated_at=now(),updated_by=$4
       WHERE company_id=$1 AND (manager_user_id=$2 OR id=ANY($3::uuid[])) AND manager_user_id IS DISTINCT FROM (CASE WHEN id=ANY($3::uuid[]) THEN $2::uuid ELSE NULL END)`,
      [company, userId, placement.managedTeamIds, p.id],
    );
  if (placement.directorUserId !== undefined)
    await c.query(
      "UPDATE tenant.users SET director_user_id=$3,updated_at=now(),updated_by=$4 WHERE company_id=$1 AND id=$2",
      [company, userId, placement.directorUserId, p.id],
    );
  if (placement.managerUserIds !== undefined)
    await c.query(
      `UPDATE tenant.users SET director_user_id=CASE WHEN id=ANY($3::uuid[]) THEN $2::uuid ELSE NULL END,updated_at=now(),updated_by=$4
       WHERE company_id=$1 AND (director_user_id=$2 OR id=ANY($3::uuid[]))`,
      [company, userId, placement.managerUserIds, p.id],
    );
  await recordTenantEvent(c, {
    companyId: company,
    actorId: p.id,
    action: "employee.placement_changed",
    resourceType: "user",
    resourceId: userId,
    after: { ...placement },
    payload: { userId },
  });
}

/** Drop links that belonged to a role someone no longer holds. */
export async function releaseLinks(
  c: PoolClient,
  p: Principal,
  userId: string,
  roles: readonly string[],
) {
  if (!roles.includes("sales_manager")) {
    await c.query(
      "UPDATE tenant.teams SET manager_user_id=NULL,version=version+1,updated_at=now(),updated_by=$3 WHERE company_id=$1 AND manager_user_id=$2",
      [p.companyId, userId, p.id],
    );
    await c.query(
      "UPDATE tenant.users SET director_user_id=NULL WHERE company_id=$1 AND id=$2 AND director_user_id IS NOT NULL",
      [p.companyId, userId],
    );
  }
  if (!roles.includes("sales_director"))
    await c.query(
      "UPDATE tenant.users SET director_user_id=NULL WHERE company_id=$1 AND director_user_id=$2",
      [p.companyId, userId],
    );
}

/** HR may arrange the hierarchy but never promote themselves through it. */
export function guardSelfPlacement(p: Principal, hr: boolean, userId: string) {
  if (hr && userId === p.id)
    throw new ForbiddenException("HR cannot change their own placement");
}
