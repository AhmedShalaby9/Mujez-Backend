import type { PoolClient } from "pg";
import type { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";

/** A user who can hand cold calls out: the company admin or a Sales Admin. */
export const COLD_MANAGER_SQL = (u: string) =>
  `${u}.status='active' AND ${u}.deleted_at IS NULL AND (${u}.identity_pool='company_admin' OR EXISTS(SELECT 1 FROM tenant.roles mr WHERE mr.company_id=${u}.company_id AND mr.key='sales_admin' AND 'leads.manage'=ANY(mr.permissions) AND (mr.id=${u}.role_id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles mar WHERE mar.company_id=${u}.company_id AND mar.user_id=${u}.id AND mar.role_id=mr.id))))`;

/** Hands cold calls back to the manager who handed them out (the unassigned
 * pool when that manager can't take them any more) and lets the manager know.
 * `clean` (Not interested) also clears the outcome and callback and hides the
 * history so far from the next salesperson. Returns how many went back. */
export async function giveBackColdCalls(
  c: PoolClient,
  companyId: string,
  o: {
    where: string;
    args?: any[];
    reason: "expired" | "not_interested";
    actorId?: string | null;
    clean?: boolean;
  },
) {
  const args = [
    companyId,
    o.reason,
    o.actorId ?? null,
    !!o.clean,
    ...(o.args ?? []),
  ];
  const r = (
    await c.query(
      `WITH due AS (
         SELECT cc.id,cc.owner_user_id AS previous,m.id AS target FROM tenant.cold_calls cc
         LEFT JOIN tenant.users m ON m.company_id=cc.company_id AND m.id=cc.distributed_by AND ${COLD_MANAGER_SQL("m")}
         WHERE cc.company_id=$1 AND ${o.where}
         FOR UPDATE OF cc SKIP LOCKED
       ), back AS (
         UPDATE tenant.cold_calls cc SET owner_user_id=d.target,assignment_expires_at=NULL,
           returned_at=CASE WHEN d.target IS NULL THEN NULL ELSE now() END,
           history_from=CASE WHEN $4 THEN now() ELSE cc.history_from END,
           outcome=CASE WHEN $4 THEN NULL ELSE cc.outcome END,
           follow_up_at=CASE WHEN $4 THEN NULL ELSE cc.follow_up_at END,
           version=cc.version+1,updated_at=now()
         FROM due d WHERE cc.company_id=$1 AND cc.id=d.id RETURNING cc.id,d.previous,d.target
       ), logged AS (
         INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,details)
         SELECT $1,b.id,$3::uuid,'unassigned',jsonb_build_object('reason',$2::text,'previousOwnerId',b.previous,'previousOwnerName',u.name,'returnedToId',b.target,'returnedToName',t.name)
         FROM back b LEFT JOIN tenant.users u ON u.company_id=$1 AND u.id=b.previous LEFT JOIN tenant.users t ON t.company_id=$1 AND t.id=b.target
         RETURNING 1
       ), told AS (
         INSERT INTO tenant.notifications(company_id,user_id,event_id,kind,required_permission,title,route)
         SELECT $1,x.target,gen_random_uuid(),'cold_call.returned','leads.read',
           CASE WHEN x.n=1 THEN 'A cold call came back to you' ELSE x.n||' cold calls came back to you' END||' · '||CASE WHEN $2='expired' THEN 'their time ended' ELSE 'not interested' END,
           '/company/cold-calls'
         FROM (SELECT target,count(*)::int AS n FROM back WHERE target IS NOT NULL GROUP BY target) x
         RETURNING 1
       )
       SELECT (SELECT count(*)::int FROM logged) AS n,(SELECT count(*)::int FROM told) AS told`,
      args,
    )
  ).rows[0];
  return r.n as number;
}

/** When a distribution period ends, contacts nobody got anywhere with go back
 * to the manager who handed them out. Converted, interested, closed and callback contacts stay with
 * their salesperson. Safe to run repeatedly inside a tenant transaction. */
export async function releaseExpiredColdCalls(
  c: PoolClient,
  companyId: string,
) {
  const released = await giveBackColdCalls(c, companyId, {
    where:
      "cc.assignment_expires_at<=now() AND cc.lead_id IS NULL AND cc.follow_up_at IS NULL AND (cc.outcome IS NULL OR cc.outcome IN ('no_answer','busy'))",
    reason: "expired",
  });
  // The rest of an ended period stays assigned until someone revokes it.
  await c.query(
    `UPDATE tenant.cold_calls SET assignment_expires_at=NULL,updated_at=now() WHERE company_id=$1 AND id IN (
       SELECT id FROM tenant.cold_calls WHERE company_id=$1 AND assignment_expires_at<=now() AND NOT (lead_id IS NULL AND follow_up_at IS NULL AND (outcome IS NULL OR outcome IN ('no_answer','busy'))) FOR UPDATE SKIP LOCKED)`,
    [companyId],
  );
  if (released)
    await recordTenantEvent(c, {
      companyId,
      actorId: null,
      action: "cold_calls.assignment_expired",
      resourceType: "cold_call_distribution",
      resourceId: companyId,
      after: { released },
      payload: { released },
    });
  return released ?? 0;
}

/** Run by the background worker for every company with due assignments. */
export async function runColdCallSweep(
  db: DatabaseService,
  stopping = () => false,
) {
  let cursor: string | null = null,
    released = 0,
    failed = 0;
  while (!stopping()) {
    const batch: { id: string }[] = await db.platform(
      async (c) =>
        (
          await c.query(
            "SELECT id FROM platform.companies WHERE status IN ('pending','trial','active') AND ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT 100",
            [cursor],
          )
        ).rows,
    );
    if (!batch.length) break;
    for (const company of batch) {
      if (stopping()) break;
      cursor = company.id;
      try {
        released += await db.tenant(company.id, (c) =>
          releaseExpiredColdCalls(c, company.id),
        );
      } catch {
        failed++;
      }
    }
  }
  return { released, failed };
}
