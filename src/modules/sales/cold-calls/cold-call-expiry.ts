import type { PoolClient } from "pg";
import type { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";

/** When a distribution period ends, contacts nobody got anywhere with go back
 * to unassigned. Converted, interested, closed and callback contacts stay with
 * their salesperson. Safe to run repeatedly inside a tenant transaction. */
export async function releaseExpiredColdCalls(
  c: PoolClient,
  companyId: string,
) {
  const released = (
    await c.query(
      `WITH due AS (
         SELECT cc.id,cc.owner_user_id AS previous FROM tenant.cold_calls cc
         WHERE cc.company_id=$1 AND cc.assignment_expires_at<=now() AND cc.lead_id IS NULL AND cc.follow_up_at IS NULL AND (cc.outcome IS NULL OR cc.outcome IN ('no_answer','busy'))
         FOR UPDATE SKIP LOCKED
       ), freed AS (
         UPDATE tenant.cold_calls cc SET owner_user_id=NULL,assignment_expires_at=NULL,version=cc.version+1,updated_at=now()
         FROM due WHERE cc.company_id=$1 AND cc.id=due.id RETURNING cc.id,due.previous
       )
       INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,details)
       SELECT $1,f.id,NULL,'unassigned',jsonb_build_object('reason','expired','previousOwnerId',f.previous,'previousOwnerName',u.name)
       FROM freed f LEFT JOIN tenant.users u ON u.company_id=$1 AND u.id=f.previous`,
      [companyId],
    )
  ).rowCount;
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
