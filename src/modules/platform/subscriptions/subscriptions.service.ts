import {
  createCustomSubscription,
  customVersion,
} from "./custom-subscription.js";
import type { SubscriptionCustomUpdate } from "./subscriptions.dto.js";
import { Optional } from "@nestjs/common";
import { SettingsService } from "../settings/settings.service.js";
import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordPlatformEvent } from "../../../infrastructure/outbox/domain-events.js";
import type {
  PlanCreate,
  PlanEdit,
  PlanInput,
  SubscriptionCreate,
  SubscriptionChange,
  SubscriptionCancel,
  CycleChange,
} from "./subscriptions.dto.js";
export const SUB_SELECT = `SELECT s.*,c.public_id AS company_ref,c.name AS company_name,v.name AS plan_name,v.revision,v.monthly_minor,v.annual_minor,v.limits,v.features FROM platform.subscriptions s JOIN platform.companies c ON c.id=s.company_id JOIN platform.plan_versions v ON v.id=s.plan_version_id`;
export function subDto(s: any) {
  const ended = new Date(s.period_end).getTime() <= Date.now();
  const status = ["canceled", "expired"].includes(s.status)
    ? s.status
    : ended
      ? s.cancel_at_period_end
        ? "canceled"
        : "expired"
      : s.status;
  const amount =
    s.cycle === "custom"
      ? s.term_amount_minor
      : s.cycle === "annual"
        ? s.annual_minor
        : s.monthly_minor;
  return {
    subId: s.public_id,
    companyId: s.company_ref,
    companyEn: s.company_name?.en,
    companyAr: s.company_name?.ar,
    plan: s.plan_key,
    planName: s.plan_name,
    planVersionId: s.plan_version_id,
    planRevision: s.revision,
    pendingVersionId: s.pending_version_id,
    pendingPlan: s.pending_plan_key ?? null,
    pendingCycle: s.pending_cycle ?? null,
    cancellationReason: s.cancellation_reason ?? null,
    cancellationNote: s.cancellation_note ?? null,
    canceledAt: s.canceled_at ? new Date(s.canceled_at).toISOString() : null,
    cycle: s.cycle,
    durationMonths: s.term_months ?? null,
    durationDays: s.term_days ?? null,
    status,
    payment: s.payment_method,
    renewsOn: new Date(s.period_end).toISOString(),
    periodStart: new Date(s.period_start).toISOString(),
    cancelAtPeriodEnd: s.cancel_at_period_end,
    amountMinor: String(amount),
    currency: "EGP",
    mrr:
      status === "active"
        ? Number(amount) /
          100 /
          (s.cycle === "custom"
            ? (s.term_months ?? Number(s.term_days) / 30.4375)
            : s.cycle === "annual"
              ? 12
              : 1)
        : 0,
    version: s.version,
  };
}
@Injectable()
export class SubscriptionsService {
  constructor(
    private readonly db: DatabaseService,
    @Optional() private readonly settings?: SettingsService,
  ) {}
  private async customModules(
    c: PoolClient,
    company: any,
    input: {
      aiEnabled?: boolean;
      hrEnabled?: boolean;
      financeEnabled?: boolean;
      attendanceEnabled?: boolean;
    },
    actor: string,
  ) {
    const after = (
      await c.query(
        "UPDATE platform.companies SET ai_enabled=coalesce($2,ai_enabled),hr_enabled=coalesce($3,hr_enabled),finance_enabled=coalesce($4,finance_enabled),attendance_enabled=coalesce($5,attendance_enabled),version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
        [
          company.id,
          input.aiEnabled ?? null,
          input.hrEnabled ?? null,
          input.financeEnabled ?? null,
          input.attendanceEnabled ?? null,
        ],
      )
    ).rows[0];
    await recordPlatformEvent(c, {
      actorId: actor,
      companyId: company.id,
      action: "company.modules_updated",
      resourceType: "company",
      resourceId: company.id,
      before: company,
      after,
      payload: { companyId: company.id },
    });
  }
  async custom(id: string, input: SubscriptionCustomUpdate, actor: string) {
    return this.db.platform(async (c) => {
      // Keep the established subscription-then-company lock order used by actions.
      const before = (
        await c.query(
          "SELECT * FROM platform.subscriptions WHERE public_id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!before) throw new NotFoundException("Subscription not found");
      if (before.version !== input.version)
        throw new ConflictException("Subscription changed; refresh first");
      const company = (
        await c.query(
          "SELECT * FROM platform.companies WHERE id=$1 FOR UPDATE",
          [before.company_id],
        )
      ).rows[0];
      if (
        ["archived", "suspended"].includes(company.status) ||
        ["canceled", "expired", "suspended"].includes(before.status) ||
        new Date(before.period_end).getTime() <= Date.now()
      )
        throw new ConflictException(
          "Create a new subscription for an ended contract",
        );
      const terms = await customVersion(c, input);
      const after = (
        await c.query(
          "UPDATE platform.subscriptions SET plan_key='custom',plan_version_id=$2,cycle='custom',term_amount_minor=$3,term_months=$4,term_days=$5,period_start=$6,period_end=$7,pending_version_id=NULL,pending_plan_key=NULL,pending_cycle=NULL,cancel_at_period_end=false,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
          [
            before.id,
            terms.versionId,
            input.amountMinor,
            input.durationMonths ?? null,
            terms.days,
            terms.starts,
            terms.ends,
          ],
        )
      ).rows[0];
      await c.query(
        "UPDATE platform.companies SET selected_plan='custom' WHERE id=$1",
        [company.id],
      );
      await this.customModules(c, company, input, actor);
      await this.event(
        c,
        actor,
        "subscription.custom_terms_updated",
        before.id,
        before,
        after,
        company.id,
      );
      return { subId: after.public_id };
    });
  }
  async event(
    c: PoolClient,
    actor: string,
    action: string,
    id: string,
    before: any,
    after: any,
    companyId?: string,
  ) {
    await recordPlatformEvent(c, {
      actorId: actor,
      action,
      resourceType: companyId ? "subscription" : "subscription_plan",
      resourceId: id,
      companyId,
      before: before ?? undefined,
      after,
      payload: { resourceId: id },
    });
  }
  async version(c: PoolClient, key: string, input: PlanInput) {
    const revision = (
      await c.query(
        "SELECT coalesce(max(revision),0)+1 AS n FROM platform.plan_versions WHERE plan_key=$1",
        [key],
      )
    ).rows[0].n;
    return (
      await c.query(
        `INSERT INTO platform.plan_versions(plan_key,revision,name,description,monthly_minor,annual_minor,limits,features) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          key,
          revision,
          { en: input.nameEn.trim(), ar: input.nameAr.trim() },
          { en: input.descEn, ar: input.descAr },
          input.monthlyMinor,
          input.annualMinor,
          {
            users: input.users ?? null,
            listings: input.listings ?? null,
            projects: input.projects ?? null,
            storageGb: input.storageGb ?? null,
            leads: input.leads ?? null,
            contacts: input.contacts ?? null,
            apiPerDay: input.apiPerDay ?? null,
          },
          { en: input.featsEn, ar: input.featsAr },
        ],
      )
    ).rows[0];
  }
  async plans() {
    return this.db.platform(async (c) => {
      const result = await c.query(
        `SELECT p.key,p.archived,p.version,v.*, (SELECT round(coalesce(sum(CASE WHEN s.cycle='annual' THEN pv.annual_minor::numeric/12 ELSE pv.monthly_minor END),0))::text FROM platform.subscriptions s JOIN platform.plan_versions pv ON pv.id=s.plan_version_id WHERE s.plan_key=p.key AND s.status='active' AND s.period_end>now()) AS mrr_minor, (SELECT count(*)::integer FROM platform.subscriptions s WHERE s.plan_key=p.key AND s.status IN ('trialing','active','past_due','suspended') AND s.period_end>now()) AS companies FROM platform.subscription_plans p JOIN LATERAL (SELECT * FROM platform.plan_versions WHERE plan_key=p.key ORDER BY revision DESC LIMIT 1) v ON true WHERE p.key<>'custom' ORDER BY CASE p.key WHEN 'starter' THEN 1 WHEN 'pro' THEN 2 WHEN 'business' THEN 3 ELSE 4 END`,
      );
      return result.rows.map((v) => ({
        key: v.key,
        archived: v.archived,
        version: v.version,
        planVersionId: v.id,
        revision: v.revision,
        nameEn: v.name.en,
        nameAr: v.name.ar,
        descEn: v.description.en,
        descAr: v.description.ar,
        monthlyMinor: Number(v.monthly_minor),
        annualMinor: Number(v.annual_minor),
        currency: v.currency,
        ...v.limits,
        featsEn: v.features.en,
        featsAr: v.features.ar,
        companies: v.companies,
        mrrMinor: v.mrr_minor,
      }));
    });
  }
  async createPlan(input: PlanCreate, actor: string) {
    try {
      return await this.db.platform(async (c) => {
        await c.query(
          "INSERT INTO platform.subscription_plans(key) VALUES ($1)",
          [input.key],
        );
        const row = await this.version(c, input.key, input);
        await this.event(c, actor, "plan.created", row.id, null, row);
        return { key: input.key, planVersionId: row.id };
      });
    } catch (error: any) {
      if (error.code === "23505")
        throw new ConflictException("Plan key already exists");
      throw error;
    }
  }
  async editPlan(key: string, input: PlanEdit, actor: string) {
    return this.db.platform(async (c) => {
      const before = (
        await c.query(
          "SELECT * FROM platform.subscription_plans WHERE key=$1 FOR UPDATE",
          [key],
        )
      ).rows[0];
      if (!before) throw new NotFoundException();
      if (before.version !== input.version)
        throw new ConflictException("Plan changed. Refresh first.");
      if (before.archived)
        throw new ConflictException("Restore the plan before editing");
      if (input.scope === "migrate" && !input.selectedIds.length)
        throw new BadRequestException("Select subscriptions to migrate");
      const row = await this.version(c, key, input);
      if (input.scope !== "new") {
        const subs = (
          await c.query(
            `SELECT * FROM platform.subscriptions WHERE plan_key=$1 AND status IN ('trialing','active','past_due','suspended') AND period_end>now() ${input.scope === "migrate" ? "AND public_id=ANY($2::text[])" : ""} ORDER BY id FOR UPDATE`,
            input.scope === "migrate" ? [key, input.selectedIds] : [key],
          )
        ).rows;
        if (
          input.scope === "migrate" &&
          subs.length !== input.selectedIds.length
        )
          throw new ConflictException(
            "Selected subscriptions are no longer eligible",
          );
        for (const sub of subs) {
          const after = (
            await c.query(
              `UPDATE platform.subscriptions SET ${input.scope === "renewal" ? "pending_version_id=$2,pending_plan_key=plan_key" : "plan_version_id=$2,pending_version_id=NULL,pending_plan_key=NULL"},version=version+1,updated_at=now() WHERE id=$1 RETURNING *`,
              [sub.id, row.id],
            )
          ).rows[0];
          await this.event(
            c,
            actor,
            "subscription.plan_terms_" + input.scope,
            sub.id,
            sub,
            after,
            sub.company_id,
          );
        }
      }
      await c.query(
        "UPDATE platform.subscription_plans SET version=version+1,updated_at=now() WHERE key=$1",
        [key],
      );
      await this.event(c, actor, "plan.revised", row.id, before, row);
      return { key, planVersionId: row.id };
    });
  }
  archivePlan(
    key: string,
    version: number,
    archived: boolean,
    actor: string,
    reason?: string,
  ) {
    return this.db.platform(async (c) => {
      const before = (
        await c.query(
          "SELECT * FROM platform.subscription_plans WHERE key=$1 FOR UPDATE",
          [key],
        )
      ).rows[0];
      if (!before) throw new NotFoundException();
      if (before.version !== version)
        throw new ConflictException("Plan changed. Refresh first.");
      const after = (
        await c.query(
          "UPDATE platform.subscription_plans SET archived=$2,version=version+1,updated_at=now() WHERE key=$1 RETURNING *",
          [key, archived],
        )
      ).rows[0];
      const v = (
        await c.query(
          "SELECT id FROM platform.plan_versions WHERE plan_key=$1 ORDER BY revision DESC LIMIT 1",
          [key],
        )
      ).rows[0];
      await this.event(
        c,
        actor,
        archived ? "plan.archived" : "plan.restored",
        v.id,
        before,
        { ...after, reason: reason ?? null },
      );
      return after;
    });
  }
  async list(page = 1, limit = 100) {
    return this.db.platform(async (c) => ({
      items: (
        await c.query(
          SUB_SELECT + " ORDER BY s.created_at DESC,s.id LIMIT $1 OFFSET $2",
          [limit, (page - 1) * limit],
        )
      ).rows.map(subDto),
      total: (
        await c.query(
          "SELECT count(*)::integer AS n FROM platform.subscriptions",
        )
      ).rows[0].n,
    }));
  }
  async currentPlan(c: PoolClient, key: string, expected: string) {
    const plan = (
      await c.query(
        "SELECT * FROM platform.subscription_plans WHERE key=$1 FOR SHARE",
        [key],
      )
    ).rows[0];
    if (!plan || plan.archived)
      throw new ConflictException("Plan unavailable for new terms");
    const row = (
      await c.query(
        "SELECT * FROM platform.plan_versions WHERE plan_key=$1 ORDER BY revision DESC LIMIT 1",
        [key],
      )
    ).rows[0];
    if (row.id !== expected)
      throw new ConflictException(
        "Plan terms changed. Refresh and confirm again.",
      );
    return row;
  }
  async create(input: SubscriptionCreate, actor: string) {
    if (input.status !== "active")
      throw new BadRequestException(
        "New subscriptions must be active. Free trials are not offered.",
      );
    try {
      return await this.db.platform(async (c) => {
        const company = (
          await c.query(
            "SELECT * FROM platform.companies WHERE public_id=$1 FOR UPDATE",
            [input.companyId],
          )
        ).rows[0];
        if (!company) throw new NotFoundException("Company not found");
        if (["archived", "suspended"].includes(company.status))
          throw new ConflictException(
            "Company cannot receive a new subscription",
          );
        if (input.customContract) {
          const result = await createCustomSubscription(
            c,
            company.id,
            actor,
            input.customContract,
            input.payment,
          );
          await this.customModules(c, company, input, actor);
          return { subId: result.id };
        }
        const plan = await this.currentPlan(c, input.plan, input.planVersionId);
        const expired = await c.query(
          "UPDATE platform.subscriptions SET status=CASE WHEN cancel_at_period_end THEN 'canceled' ELSE 'expired' END,version=version+1 WHERE company_id=$1 AND period_end<=now() AND status IN ('trialing','active','past_due','suspended') RETURNING *",
          [company.id],
        );
        for (const old of expired.rows)
          await this.event(
            c,
            actor,
            "subscription.expired",
            old.id,
            null,
            old,
            company.id,
          );
        const id = randomUUID();
        const period = input.cycle === "annual" ? "1 year" : "1 month";
        const row = (
          await c.query(
            `INSERT INTO platform.subscriptions(id,public_id,company_id,plan_key,plan_version_id,cycle,status,payment_method,period_end) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()+$9::interval) RETURNING *`,
            [
              id,
              "SUB-" + id.toUpperCase(),
              company.id,
              input.plan,
              plan.id,
              input.cycle,
              input.status,
              input.payment,
              period,
            ],
          )
        ).rows[0];
        await this.event(
          c,
          actor,
          "subscription.created",
          id,
          null,
          row,
          company.id,
        );
        return { subId: row.public_id };
      });
    } catch (error: any) {
      if (error.code === "23505")
        throw new ConflictException(
          "Company already has a current subscription",
        );
      throw error;
    }
  }
  async history(id: string) {
    return this.db.platform(async (c) => {
      const sub = (
        await c.query(
          "SELECT id FROM platform.subscriptions WHERE public_id=$1",
          [id],
        )
      ).rows[0];
      if (!sub) throw new NotFoundException();
      return {
        items: (
          await c.query(
            "SELECT a.id,a.action,a.before,a.after,a.at,u.name AS actor FROM platform.audit_logs a LEFT JOIN platform.users u ON u.id=a.actor_platform_user_id WHERE a.resource='subscription' AND a.resource_id=$1 ORDER BY a.at,a.id LIMIT 1000",
            [sub.id],
          )
        ).rows,
      };
    });
  }
  async cycle(id: string, input: CycleChange, actor: string) {
    return this.db.platform(async (c) => {
      const before = (
        await c.query(
          "SELECT * FROM platform.subscriptions WHERE public_id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!before) throw new NotFoundException();
      if (before.cycle === "custom")
        throw new ConflictException(
          "Edit the custom term instead of scheduling a monthly or annual plan cycle",
        );
      if (
        before.version !== input.version ||
        before.cancel_at_period_end ||
        new Date(before.period_end).getTime() <= Date.now() ||
        ["canceled", "expired", "suspended"].includes(before.status)
      )
        throw new ConflictException(
          "Subscription changed or cannot schedule renewal terms",
        );
      const after = (
        await c.query(
          "UPDATE platform.subscriptions SET pending_cycle=$2,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
          [before.id, input.cycle],
        )
      ).rows[0];
      await this.event(
        c,
        actor,
        "subscription.cycle_scheduled",
        before.id,
        before,
        after,
        before.company_id,
      );
      return subDto(
        (await c.query(SUB_SELECT + " WHERE s.id=$1", [before.id])).rows[0],
      );
    });
  }
  async action(
    id: string,
    version: number,
    action: string,
    actor: string,
    input?: SubscriptionChange | SubscriptionCancel,
  ) {
    return this.db.platform(async (c) => {
      // Read/lock plan before subscription to keep lock order consistent with bulk plan edits.
      const target =
        action === "change" && input
          ? await this.currentPlan(
              c,
              (input as SubscriptionChange).plan,
              (input as SubscriptionChange).planVersionId,
            )
          : null;
      const before = (
        await c.query(
          "SELECT * FROM platform.subscriptions WHERE public_id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!before) throw new NotFoundException("Subscription not found");
      if (before.version !== version)
        throw new ConflictException("Subscription changed. Refresh first.");
      const company = (
        await c.query("SELECT status FROM platform.companies WHERE id=$1", [
          before.company_id,
        ])
      ).rows[0];
      if (
        ["archived", "suspended"].includes(company.status) &&
        action !== "cancel"
      )
        throw new ConflictException("Company unavailable");
      if (before.cycle === "custom" && action === "change")
        throw new ConflictException(
          "Edit this custom subscription instead of selecting a plan",
        );
      let after;
      if (action === "cancel") {
        if (
          (before.cancel_at_period_end && input?.when !== "now") ||
          ["canceled", "expired"].includes(before.status) ||
          new Date(before.period_end).getTime() <= Date.now()
        )
          throw new ConflictException(
            "Subscription is already ending or ended",
          );
        after = (
          await c.query(
            "UPDATE platform.subscriptions SET cancel_at_period_end=$2,status=CASE WHEN $2 THEN status ELSE 'canceled' END,period_end=CASE WHEN $2 THEN period_end ELSE greatest(now(),period_start+interval '1 microsecond') END,cancellation_reason=$3,cancellation_note=$4,cancellation_requested_at=now(),canceled_at=CASE WHEN $2 THEN NULL ELSE now() END,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
            [
              before.id,
              input?.when !== "now",
              (input as SubscriptionCancel | undefined)?.reason ?? "other",
              (input as SubscriptionCancel | undefined)?.note ?? "",
            ],
          )
        ).rows[0];
      } else if (action === "change") {
        if (
          ["canceled", "expired"].includes(before.status) ||
          new Date(before.period_end).getTime() <= Date.now() ||
          before.cancel_at_period_end
        )
          throw new ConflictException(
            "Cannot change an ending or ended subscription",
          );
        after = (
          await c.query(
            input?.when === "renewal"
              ? "UPDATE platform.subscriptions SET pending_plan_key=$2,pending_version_id=$3,pending_cycle=coalesce($4,pending_cycle),version=version+1,updated_at=now() WHERE id=$1 RETURNING *"
              : "UPDATE platform.subscriptions SET plan_key=$2,plan_version_id=$3,pending_version_id=NULL,pending_plan_key=NULL,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
            input?.when === "renewal"
              ? [
                  before.id,
                  (input as SubscriptionChange).plan,
                  target.id,
                  (input as SubscriptionChange).cycle ?? null,
                ]
              : [before.id, (input as SubscriptionChange).plan, target.id],
          )
        ).rows[0];
      } else {
        if (before.status === "suspended")
          throw new ConflictException(
            "Suspended subscriptions require review before renewal",
          );
        const planVersion = before.pending_version_id ?? before.plan_version_id;
        const cycle = before.pending_cycle ?? before.cycle;
        const interval =
          cycle === "custom"
            ? before.term_months
              ? before.term_months + " months"
              : before.term_days + " days"
            : cycle === "annual"
              ? "1 year"
              : "1 month";
        try {
          after = (
            await c.query(
              `UPDATE platform.subscriptions SET plan_key=coalesce(pending_plan_key,plan_key),plan_version_id=$2,pending_version_id=NULL,pending_plan_key=NULL,cycle=$4,pending_cycle=NULL,status='active',cancel_at_period_end=false,period_start=greatest(now(),period_end),period_end=greatest(now(),period_end)+$3::interval,version=version+1,updated_at=now() WHERE id=$1 RETURNING *`,
              [before.id, planVersion, interval, cycle],
            )
          ).rows[0];
        } catch (error: any) {
          if (error.code === "23505")
            throw new ConflictException("A newer subscription already exists");
          throw error;
        }
      }
      await this.event(
        c,
        actor,
        "subscription." + action,
        before.id,
        before,
        after,
        before.company_id,
      );
      return subDto(
        (await c.query(SUB_SELECT + " WHERE s.id=$1", [before.id])).rows[0],
      );
    });
  }
}
