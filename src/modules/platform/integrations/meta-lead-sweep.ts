import { randomBytes } from "node:crypto";
import type { DatabaseService } from "../../../infrastructure/database/database.service.js";
import type { Environment } from "../../../config/env.js";
import { unseal } from "../../identity/welcome/welcome.service.js";
import { pickRoute } from "../../administration/routing/routing-picker.js";
import { normalizePhone } from "../../sales/leads/sales.service.js";
import { requireCrmSlot } from "../../../common/auth/crm-quota.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";

const ref = (prefix: string) =>
  prefix + "-" + randomBytes(6).toString("hex").toUpperCase();

type FieldData = Array<{ name: string; values?: string[] }>;
function fieldValue(fields: FieldData, name: string) {
  return fields.find((f) => f.name === name)?.values?.[0];
}
function leadName(fields: FieldData) {
  const full = fieldValue(fields, "full_name");
  if (full) return full;
  const first = fieldValue(fields, "first_name"),
    last = fieldValue(fields, "last_name");
  return [first, last].filter(Boolean).join(" ") || "Meta Lead";
}
async function fetchLeadFields(
  leadgenId: string,
  token: string,
  apiVersion: string,
) {
  const res = await fetch(
    `https://graph.facebook.com/${apiVersion}/${leadgenId}?access_token=${encodeURIComponent(token)}`,
    {
      signal: AbortSignal.timeout(8000),
      redirect: "error",
      headers: { Accept: "application/json" },
    },
  );
  const body: any = await res.json().catch(() => null);
  if (!res.ok || !body) throw Error(body?.error?.message ?? "Graph API request failed");
  return (body.field_data ?? []) as FieldData;
}

/** Mirrors sla-sweep.ts: a plain sweep function driving raw SQL + pickRoute()
 * directly, with actorId null for this system-originated action, run by a
 * standalone polling worker rather than through SalesService.write(). */
export async function runMetaLeadSweep(
  db: Pick<DatabaseService, "platform" | "tenant">,
  env: Pick<Environment, "WELCOME_ENCRYPTION_KEY" | "META_API_VERSION">,
  shouldStop = () => false,
) {
  const connections = await db.platform(
    async (c) =>
      (
        await c.query(
          "SELECT mc.id,mc.company_id,mc.page_access_token,mc.project_id,(co.company_type='brokerage') AS is_brokerage FROM platform.meta_connections mc JOIN platform.companies co ON co.id=mc.company_id WHERE mc.status='active' ORDER BY mc.company_id",
        )
      ).rows,
  );
  let created = 0,
    skipped = 0,
    failed = 0;
  for (const conn of connections) {
    if (shouldStop()) break;
    const events = await db.platform(
      async (c) =>
        (
          await c.query(
            "SELECT id,leadgen_id FROM platform.meta_lead_events WHERE connection_id=$1 AND status='pending' ORDER BY received_at LIMIT 25",
            [conn.id],
          )
        ).rows,
    );
    if (!events.length) continue;
    let token: string;
    try {
      token = unseal(
        conn.page_access_token,
        env.WELCOME_ENCRYPTION_KEY!,
        `meta:${conn.id}`,
      );
    } catch {
      await db.platform((c) =>
        c.query(
          "UPDATE platform.meta_connections SET status='error',last_error=$2,updated_at=now() WHERE id=$1",
          [conn.id, "Stored page access token could not be decrypted"],
        ),
      );
      continue;
    }
    for (const event of events) {
      if (shouldStop()) break;
      try {
        const fields = await fetchLeadFields(
          event.leadgen_id,
          token,
          env.META_API_VERSION,
        );
        const rawPhone = fieldValue(fields, "phone_number");
        if (!rawPhone) throw Error("Lead has no phone number");
        const phone = normalizePhone(rawPhone);
        const email = fieldValue(fields, "email")?.toLowerCase() ?? null;
        const name = leadName(fields);
        const outcome = await db.tenant(conn.company_id, async (c) => {
          await c.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,80425115))",
            ["sales:" + conn.company_id],
          );
          const existing = await c.query(
            "SELECT id FROM tenant.leads WHERE company_id=$1 AND (phone=$2 OR ($3::text IS NOT NULL AND lower(email)=lower($3))) AND archived_at IS NULL LIMIT 1",
            [conn.company_id, phone, email],
          );
          if (existing.rowCount) return "duplicate" as const;
          const routed = await pickRoute(
            c,
            conn.company_id,
            { source: "social", segment: null, budgetMinor: null },
            true,
          );
          await requireCrmSlot(c, conn.company_id, "leads");
          const project = conn.project_id
            ? (
                await c.query(
                  "SELECT id FROM tenant.projects WHERE company_id=$1 AND id=$2 AND archived_at IS NULL",
                  [conn.company_id, conn.project_id],
                )
              ).rows[0]?.id ?? null
            : null;
          const l = (
            await c.query(
              `INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,budget_minor,source,owner_user_id,score,campaign_id,routing_rule_id,assigned_at,email,brokerage_status,project_id) VALUES($1,$2,$3,$4,NULL,$5,NULL,'social',$6,NULL,NULL,$7,CASE WHEN $6::uuid IS NULL THEN NULL ELSE now() END,$8,$9,$10) RETURNING id`,
              [
                conn.company_id,
                ref("L"),
                { en: name, ar: name },
                phone,
                { en: "Lead from Meta Ads", ar: "عميل محتمل من إعلانات ميتا" },
                routed?.userId ?? null,
                routed?.ruleId ?? null,
                email,
                conn.is_brokerage ? "new_lead" : null,
                project,
              ],
            )
          ).rows[0];
          await c.query(
            "INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,details) VALUES($1,$2,NULL,'lead.created',$3)",
            [
              conn.company_id,
              l.id,
              { source: "social", leadgenId: event.leadgen_id },
            ],
          );
          await recordTenantEvent(c, {
            companyId: conn.company_id,
            actorId: null,
            action: "lead.created",
            resourceType: "lead",
            resourceId: l.id,
            after: { source: "social", leadgenId: event.leadgen_id, projectId: project },
            payload: {
              leadId: l.id,
              kind: "lead.created",
              leadgenId: event.leadgen_id,
            },
          });
          if (routed)
            await recordTenantEvent(c, {
              companyId: conn.company_id,
              actorId: null,
              action: "lead.routed",
              resourceType: "lead",
              resourceId: l.id,
              after: { ownerId: routed.userId, ruleId: routed.ruleId },
              payload: { leadId: l.id, kind: "lead.routed" },
            });
          return "created" as const;
        });
        await db.platform((c) =>
          c.query(
            "UPDATE platform.meta_lead_events SET status='processed',processed_at=now() WHERE id=$1",
            [event.id],
          ),
        );
        if (outcome === "created") created++;
        else skipped++;
      } catch (e) {
        await db.platform((c) =>
          c.query(
            "UPDATE platform.meta_lead_events SET status='failed',error=$2,processed_at=now() WHERE id=$1",
            [
              event.id,
              String(e instanceof Error ? e.message : e).slice(0, 500),
            ],
          ),
        );
        failed++;
      }
    }
    await db.platform((c) =>
      c.query(
        "UPDATE platform.meta_connections SET last_sync_at=now(),last_error=NULL WHERE id=$1",
        [conn.id],
      ),
    );
  }
  return { checkedConnections: connections.length, created, skipped, failed };
}
