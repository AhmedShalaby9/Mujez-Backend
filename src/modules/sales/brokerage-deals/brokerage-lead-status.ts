import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";

/** Deal progress, lowest first, and the lead status each step gives. */
const STEPS = [
  ["eoi", "eoi"],
  ["reservation", "reserved"],
  ["contracted", "closed_deal"],
] as const;
const FROM_DEALS: readonly string[] = STEPS.map(([, status]) => status);

/** Set a lead's status from its most advanced deal. A deal waiting for approval
 * (or rejected) counts as its last approved state. With no live deal left, the
 * status from before the first deal returns. Call after the deal event is
 * recorded, inside the same transaction. */
export async function syncLeadWithDeals(
  c: PoolClient,
  p: Principal,
  leadId: string,
  dealId: string,
) {
  const lead = (
    await c.query(
      "SELECT brokerage_status,stage,pre_deal_status,pre_deal_stage FROM tenant.leads WHERE company_id=$1 AND id=$2 FOR UPDATE",
      [p.companyId, leadId],
    )
  ).rows[0];
  if (!lead) return;
  const levels = (
    await c.query(
      `SELECT CASE WHEN d.status='cancelled' THEN NULL WHEN d.approval_status='approved' THEN d.status
         ELSE (SELECT e.snapshot->>'status' FROM tenant.brokerage_deal_events e WHERE e.company_id=d.company_id AND e.deal_id=d.id AND e.snapshot->>'approvalStatus'='approved' AND e.snapshot->>'leadId'=d.lead_id::text ORDER BY e.created_at DESC,e.version DESC LIMIT 1) END AS level
       FROM tenant.brokerage_deals d WHERE d.company_id=$1 AND d.lead_id=$2`,
      [p.companyId, leadId],
    )
  ).rows.map((r) => r.level as string | null);
  const target = [...STEPS].reverse().find(([deal]) => levels.includes(deal));
  const current: string = lead.brokerage_status ?? "new_lead";
  let status = current,
    stage: string = lead.stage,
    preStatus: string | null = lead.pre_deal_status,
    preStage: string | null = lead.pre_deal_stage;
  if (target) {
    preStatus ??= current;
    preStage ??= lead.stage;
    status = target[1];
    if (status === "closed_deal") stage = "won";
    // No longer a signed contract: reopen the pipeline stage.
    else if (stage === "won") stage = preStage ?? stage;
  } else if (preStatus) {
    // Leave a status someone has since chosen by hand.
    if (FROM_DEALS.includes(current)) {
      status = preStatus;
      stage = preStage ?? stage;
    }
    preStatus = preStage = null;
  }
  const changed = status !== current || stage !== lead.stage;
  if (
    !changed &&
    preStatus === lead.pre_deal_status &&
    preStage === lead.pre_deal_stage
  )
    return;
  await c.query(
    `UPDATE tenant.leads SET brokerage_status=$3,stage=$4,pre_deal_status=$5,pre_deal_stage=$6,
       stage_changed_at=CASE WHEN stage<>$4 THEN now() ELSE stage_changed_at END,
       version=version+CASE WHEN $7::boolean THEN 1 ELSE 0 END,updated_at=now()
     WHERE company_id=$1 AND id=$2`,
    [p.companyId, leadId, status, stage, preStatus, preStage, changed],
  );
  if (!changed) return;
  await c.query(
    "INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,details) VALUES($1,$2,$3,$4,$5)",
    [
      p.companyId,
      leadId,
      p.id,
      "lead.status_changed",
      JSON.stringify({
        from: current,
        to: status,
        dealId,
        reason: "Updated from the deal",
      }),
    ],
  );
  await recordTenantEvent(c, {
    companyId: p.companyId!,
    actorId: p.id,
    action:
      status === "closed_deal"
        ? "lead.closed_by_deal"
        : "lead.status_changed_by_deal",
    resourceType: "lead",
    resourceId: leadId,
    after: { brokerageStatus: status, stage },
    payload: { dealId },
  });
}
