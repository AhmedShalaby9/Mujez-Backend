import { tenantFeature } from "../../../common/auth/tenant-features.js";
import { Injectable } from "@nestjs/common";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { SalesService } from "../../sales/leads/sales.service.js";
import {
  STAGES,
  BROKERAGE_LEAD_STATUSES,
} from "../../sales/leads/leads.dto.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { renderCompanyReportPdf } from "./report-pdf.js";
import type { ReportQuery, ReportExport } from "./reports.dto.js";
export function reportStart(today: string, period: string) {
  const [year, month] = today.split("-").map(Number);
  return (
    String(year) +
    "-" +
    String(
      period === "ytd"
        ? 1
        : period === "quarter"
          ? Math.floor((month! - 1) / 3) * 3 + 1
          : month,
    ).padStart(2, "0") +
    "-01"
  );
}
export function safeCsv(v: unknown) {
  let s = String(v ?? "");
  if (/^[\s\u0000-\u001f]*[=+@-]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
export function amountMajor(v: string) {
  const n = BigInt(v);
  return String(n / 100n) + "." + String(n % 100n).padStart(2, "0");
}
/** Whether a report may include commissions, and whether the company is a
 * brokerage (deals and deal commissions instead of contracts). */
export function reportAccess(p: Principal): [boolean, boolean] {
  const brokerage =
    (p.company?.type ?? p.workspace?.company.type) === "brokerage";
  return [
    brokerage
      ? p.permissions.includes("leads.read")
      : p.permissions.includes("commissions.read"),
    brokerage,
  ];
}
const SOURCES = [
  "manual",
  "referral",
  "website",
  "phone",
  "walk_in",
  "social",
  "other",
  "business_card",
  "qr_scan",
];
@Injectable()
export class CompanyReportsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}
  async read(
    c: PoolClient,
    companyId: string,
    period: string,
    segment?: string,
    includeCommissions = true,
    brokerage = false,
  ) {
    const clock = (
        await c.query(
          "SELECT now() AS at,(now() AT TIME ZONE 'Africa/Cairo')::date::text AS today",
        )
      ).rows[0],
      from = reportStart(clock.today, period),
      args = [companyId, from, clock.today, segment ?? null];
    const cohort =
        "l.company_id=$1 AND l.created_at>=($2::date::timestamp AT TIME ZONE 'Africa/Cairo') AND l.created_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo') AND ($4::text IS NULL OR l.segment=$4)",
      // Signed sales: contract-based companies sign tenant.contracts; a
      // brokerage's signed sales are its deals approved as contracts.
      src = brokerage
        ? {
            from: "tenant.brokerage_deals ct LEFT JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id",
            where:
              "ct.company_id=$1 AND ct.status='contracted' AND ct.approval_status='approved' AND (ct.contracted_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date AND ($4::text IS NULL OR l.segment=$4)",
            date: "(ct.contracted_at AT TIME ZONE 'Africa/Cairo')::date",
            value: "ct.unit_value_minor",
            owner: "ct.agent_id",
          }
        : {
            from: "tenant.contracts ct JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id",
            where:
              "ct.company_id=$1 AND ct.status='signed' AND ct.type='sale' AND ct.signed_date BETWEEN $2::date AND $3::date AND ($4::text IS NULL OR l.segment=$4)",
            date: "ct.signed_date",
            value: "ct.value_minor",
            owner: "ct.owner_id",
          };
    // A brokerage works its leads by lead status (the pipeline columns); an
    // office by stage. A brokerage lead counts as won when it closed a deal.
    const stageColumn = brokerage
        ? "coalesce(l.brokerage_status,'new_lead')"
        : "l.stage",
      wonWhere = brokerage
        ? "l.brokerage_status='closed_deal'"
        : "l.stage='won'";
    const stages = (
      await c.query(
        `SELECT ${stageColumn} AS stage,count(*)::int AS n FROM tenant.leads l WHERE ` +
          cohort +
          " GROUP BY 1",
        args,
      )
    ).rows;
    const sources = (
      await c.query(
        `SELECT l.source,count(*)::int AS leads,count(*) FILTER(WHERE ${wonWhere})::int AS won FROM tenant.leads l WHERE ` +
          cohort +
          " GROUP BY l.source",
        args,
      )
    ).rows;
    const volume = (
      await c.query(
        `WITH months AS (SELECT generate_series(date_trunc('month',$2::date),date_trunc('month',$3::date),interval '1 month')::date AS d),sales AS (SELECT to_char(${src.date},'YYYY-MM') AS month,count(*)::int AS deals,sum(${src.value})::text AS value FROM ${src.from} WHERE ${src.where} GROUP BY to_char(${src.date},'YYYY-MM')) SELECT` +
          " to_char(m.d,'YYYY-MM') AS month,coalesce(s.deals,0)::int AS deals,coalesce(s.value,'0') AS value_minor FROM months m LEFT JOIN sales s ON s.month=to_char(m.d,'YYYY-MM') ORDER BY m.d",
        args,
      )
    ).rows;
    const owners = (
      await c.query(
        "WITH cohort AS (SELECT l.owner_user_id,count(*)::int AS leads FROM tenant.leads l WHERE " +
          cohort +
          ` GROUP BY l.owner_user_id),sales AS (SELECT ${src.owner} AS owner_id,count(*)::int AS deals,sum(${src.value}) AS amount FROM ${src.from} WHERE ${src.where} GROUP BY ${src.owner}) SELECT` +
          " u.id,u.name,coalesce(co.leads,0)::int AS leads,coalesce(s.deals,0)::int AS deals,coalesce(s.amount,0)::text AS sale_value_minor FROM tenant.users u LEFT JOIN cohort co ON co.owner_user_id=u.id LEFT JOIN sales s ON s.owner_id=u.id WHERE u.company_id=$1 AND (u.status='active' OR co.leads>0 OR s.deals>0) ORDER BY coalesce(s.amount,0) DESC,coalesce(co.leads,0) DESC,u.name,u.id LIMIT 100",
        args,
      )
    ).rows;
    const unassigned = (
      await c.query(
        "SELECT (SELECT count(*)::int FROM tenant.leads l WHERE " +
          cohort +
          ` AND l.owner_user_id IS NULL) AS leads,(SELECT count(*)::int FROM ${src.from} WHERE ${src.where} AND ${src.owner} IS NULL) AS deals,(SELECT coalesce(sum(${src.value}),0)::text FROM ${src.from} WHERE ${src.where} AND ${src.owner} IS NULL) AS sale_value_minor`,
        args,
      )
    ).rows[0];
    if (unassigned.leads || unassigned.deals)
      owners.push({ id: null, name: null, ...unassigned });
    const commissionsAvailable =
      includeCommissions &&
      (brokerage || (await tenantFeature(c, companyId, "commissions")));
    // A brokerage's commissions are the Sales Admin's deal commission entries.
    const paid = !commissionsAvailable
      ? null
      : brokerage
        ? (
            await c.query(
              "SELECT coalesce(sum(e.amount_minor),0)::text AS amount FROM tenant.deal_commission_entries e JOIN tenant.brokerage_deals d ON d.company_id=e.company_id AND d.id=e.deal_id LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id WHERE e.company_id=$1 AND (e.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date AND ($4::text IS NULL OR l.segment=$4)",
              args,
            )
          ).rows[0].amount
        : (
            await c.query(
              "SELECT coalesce(sum(m.gross_minor),0)::text AS amount FROM tenant.commissions m JOIN tenant.contracts ct ON ct.company_id=m.company_id AND ct.id=m.contract_id JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id WHERE m.company_id=$1 AND m.status='paid' AND m.paid_date BETWEEN $2::date AND $3::date AND ($4::text IS NULL OR l.segment=$4)",
              args,
            )
          ).rows[0].amount;
    // Brokerage cold calls: where every contact stands now, and the calls
    // logged in the period by outcome. A contact marked as potential stays a
    // cold call and sits on the pipeline under its lead status.
    const coldCalls = brokerage
      ? await (async () => {
          const now = (
            await c.query(
              `SELECT count(*)::int AS total,
                count(*) FILTER(WHERE cc.pipeline_status IS NOT NULL)::int AS on_pipeline,
                count(*) FILTER(WHERE cc.pipeline_status IS NULL AND cc.lead_id IS NULL AND coalesce(cc.outcome,'') IN ('not_interested','closed_outside','wrong_number'))::int AS closed,
                count(*) FILTER(WHERE cc.pipeline_status IS NULL AND cc.lead_id IS NULL AND cc.outcome IS NULL)::int AS not_called,
                count(*) FILTER(WHERE cc.pipeline_status IS NULL AND cc.lead_id IS NULL AND cc.outcome IS NOT NULL AND cc.outcome NOT IN ('not_interested','closed_outside','wrong_number'))::int AS in_progress,
                count(*) FILTER(WHERE cc.owner_user_id IS NULL AND cc.pipeline_status IS NULL AND cc.lead_id IS NULL)::int AS unassigned
               FROM tenant.cold_calls cc WHERE cc.company_id=$1`,
              [companyId],
            )
          ).rows[0];
          const pipeline = (
            await c.query(
              "SELECT cc.pipeline_status AS status,count(*)::int AS n FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.pipeline_status IS NOT NULL GROUP BY cc.pipeline_status ORDER BY count(*) DESC,cc.pipeline_status",
              [companyId],
            )
          ).rows;
          const outcomes = (
            await c.query(
              "SELECT a.outcome,count(*)::int AS n FROM tenant.cold_call_activities a WHERE a.company_id=$1 AND a.kind='call' AND a.outcome IS NOT NULL AND a.created_at>=($2::date::timestamp AT TIME ZONE 'Africa/Cairo') AND a.created_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo') GROUP BY a.outcome ORDER BY count(*) DESC,a.outcome",
              [companyId, from, clock.today],
            )
          ).rows;
          const marked = (
            await c.query(
              "SELECT count(*)::int AS n FROM tenant.cold_call_activities a WHERE a.company_id=$1 AND a.kind='pipeline_status' AND coalesce(a.details->>'from','')='' AND a.created_at>=($2::date::timestamp AT TIME ZONE 'Africa/Cairo') AND a.created_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')",
              [companyId, from, clock.today],
            )
          ).rows[0].n;
          return {
            total: now.total,
            notCalled: now.not_called,
            inProgress: now.in_progress,
            onPipeline: now.on_pipeline,
            closed: now.closed,
            unassigned: now.unassigned,
            pipeline: pipeline.map((r) => ({ status: r.status, count: r.n })),
            callsLogged: outcomes.reduce((a, r) => a + r.n, 0),
            movedToPipeline: marked,
            outcomes: outcomes.map((r) => ({ outcome: r.outcome, count: r.n })),
          };
        })()
      : null;
    return {
      coldCalls,
      asOf: new Date(clock.at).toISOString(),
      today: clock.today,
      from,
      to: clock.today,
      timeZone: "Africa/Cairo",
      period,
      segment: segment ?? "all",
      currency: "EGP",
      volume: volume.map((v) => ({
        month: v.month,
        deals: v.deals,
        valueMinor: v.value_minor,
      })),
      // "status" for a brokerage (lead statuses, not ordered steps), "stage"
      // for an office (an ordered funnel).
      funnelKind: brokerage ? "status" : "stage",
      funnel: (brokerage ? BROKERAGE_LEAD_STATUSES : STAGES).map((key) => ({
        key,
        count: stages.find((s) => s.stage === key)?.n ?? 0,
      })),
      sources: SOURCES.map((key) => {
        const s = sources.find((s) => s.source === key);
        return {
          key,
          leads: s?.leads ?? 0,
          won: s?.won ?? 0,
          conversion: s?.leads
            ? Math.round((s.won / s.leads) * 1000) / 10
            : null,
        };
      }),
      owners: owners.map((o) => ({
        id: o.id,
        name: o.name,
        leads: o.leads,
        deals: o.deals,
        saleValueMinor: o.sale_value_minor,
      })),
      summary: {
        leads: stages.reduce((a, s) => a + s.n, 0),
        signedSales: volume.reduce((a, v) => a + v.deals, 0),
        signedSaleValueMinor: String(
          volume.reduce((a, v) => a + BigInt(v.value_minor), 0n),
        ),
        recordedPaidCommissionMinor: paid,
      },
    };
  }
  async report(p: Principal, q: ReportQuery) {
    await this.sales.access(p, "reports.read");
    return this.db.tenant(
      p.companyId!,
      (c) =>
        this.read(c, p.companyId!, q.period, q.segment, ...reportAccess(p)),
      true,
    );
  }
  async export(p: Principal, b: ReportExport) {
    await this.sales.access(p, "reports.read");
    return this.sales.write(
      p,
      "reports.export",
      "reports.export",
      b,
      async (c) => {
        const data = await this.read(
          c,
          p.companyId!,
          b.period,
          b.segment,
          ...reportAccess(p),
        );
        const rows: unknown[][] = [
          ["Mujez company report", "Africa/Cairo", data.from, data.to],
          ["Metric", "Count", "EGP"],
          ["Retained leads in cohort", data.summary.leads, ""],
          [
            "Currently signed sale agreements",
            data.summary.signedSales,
            amountMajor(data.summary.signedSaleValueMinor),
          ],
          [
            "Manually recorded paid commissions",
            "",
            data.summary.recordedPaidCommissionMinor === null
              ? ""
              : amountMajor(data.summary.recordedPaidCommissionMinor),
          ],
          [],
          ["Month", "Signed sales", "Signed sale value (EGP)"],
          ...data.volume.map((v) => [
            v.month,
            v.deals,
            amountMajor(v.valueMinor),
          ]),
          [],
          [
            data.funnelKind === "status"
              ? "Current cohort lead status"
              : "Current cohort stage",
            "Leads",
          ],
          ...data.funnel.map((f) => [f.key, f.count]),
          [],
          ["Lead source", "Retained cohort leads", "Current won %"],
          ...data.sources.map((s) => [s.key, s.leads, s.conversion ?? ""]),
          [],
          [
            "Current assignee / contract owner",
            "Cohort leads",
            "Signed sales",
            "Signed sale value (EGP)",
          ],
          ...data.owners.map((o) => [
            o.name ?? (b.lang === "ar" ? "غير مسند" : "Unassigned"),
            o.leads,
            o.deals,
            amountMajor(o.saleValueMinor),
          ]),
        ];
        const content =
          "\uFEFF" + rows.map((r) => r.map(safeCsv).join(",")).join("\r\n");
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "report.exported",
          resourceType: "report",
          resourceId: p.companyId!,
          after: {
            period: b.period,
            from: data.from,
            to: data.to,
            segment: b.segment ?? "all",
          },
          payload: { period: b.period, rowCount: rows.length },
        });
        return {
          fileName: "mujez-report-" + data.from + "-" + data.to + ".csv",
          content,
        };
      },
    );
  }
  async exportPdf(p: Principal, b: ReportExport) {
    await this.sales.access(p, "reports.read");
    // Fetched before entering the tenant transaction below: platform and
    // tenant data live in separate connection pools, and nesting one inside
    // the other's callback is both poor practice and (in the single-queue
    // test harness) a deadlock.
    const company = await this.db.platform((pc) =>
      pc.query<{ en: string }>(
        "SELECT name->>'en' AS en FROM platform.companies WHERE id=$1",
        [p.companyId],
      ),
    );
    return this.sales.write(
      p,
      "reports.export",
      "reports.export.pdf",
      b,
      async (c) => {
        const data = await this.read(
          c,
          p.companyId!,
          b.period,
          b.segment,
          ...reportAccess(p),
        );
        const pdf = await renderCompanyReportPdf(
          data,
          company.rows[0]?.en ?? "Mujez CRM",
        );
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "report.exported",
          resourceType: "report",
          resourceId: p.companyId!,
          after: {
            period: b.period,
            from: data.from,
            to: data.to,
            segment: b.segment ?? "all",
            format: "pdf",
          },
          payload: { period: b.period, format: "pdf" },
        });
        return {
          fileName: "mujez-report-" + data.from + "-" + data.to + ".pdf",
          content: pdf.toString("base64"),
        };
      },
    );
  }
}
