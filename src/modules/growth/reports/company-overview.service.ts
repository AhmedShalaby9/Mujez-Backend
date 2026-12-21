import { isRestricted, visibleUsers } from "../../../common/auth/visibility.js";
import { NOT_CONTACTED_SQL } from "../../sales/leads/contact-sql.js";
import { tenantFeature } from "../../../common/auth/tenant-features.js";
import { Injectable } from "@nestjs/common";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { SalesService } from "../../sales/leads/sales.service.js";
import { CompanyReportsService } from "./reports.service.js";
/** Lead statuses that are out of the pipeline. */
const CLOSED = "'closed_deal','closed_outside','non_potential','wrong_number'";
const MONTH = "date_trunc('month',$3::date)::date";
const PREV = "(date_trunc('month',$3::date)-interval '1 month')::date";
/** The same day of last month, or its last day when it is shorter. */
const PREV_TO = `least((date_trunc('month',$3::date)-interval '1 month')::date+($3::date-${MONTH}),${MONTH}-1)`;
@Injectable()
export class CompanyOverviewService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
    private readonly reports: CompanyReportsService,
  ) {}
  async overview(p: Principal, segment?: string) {
    // The admin opens it with workspace.view; sales roles (a team's records,
    // or the whole company for a Sales Admin) with leads.read.
    await this.sales.access(
      p,
      isRestricted(p) || !p.permissions.includes("workspace.view")
        ? "leads.read"
        : "workspace.view",
    );
    const can = (key: string) =>
      p.permissions.includes(key) &&
      (!isRestricted(p) || !["reports.read", "routing.read"].includes(key));
    let worker: any = null;
    if (can("routing.read"))
      worker = await this.db.platform(
        async (c) =>
          (
            await c.query(
              "SELECT seen_at,seen_at>now()-interval '2 minutes' AS healthy FROM platform.worker_heartbeats WHERE key='lead-routing'",
            )
          ).rows[0] ?? null,
      );
    return this.db.tenant(
      p.companyId!,
      async (c) => {
        const clock = (
            await c.query(
              "SELECT now() AS at,(now() AT TIME ZONE 'Africa/Cairo')::date::text AS today",
            )
          ).rows[0],
          params = [p.companyId, segment ?? null, visibleUsers(p)],
          dated = [p.companyId, segment ?? null, clock.today, visibleUsers(p)],
          result: any = {
            asOf: new Date(clock.at).toISOString(),
            today: clock.today,
            timeZone: "Africa/Cairo",
            segment: segment ?? "all",
            metrics: {},
            todayTasks: null,
            keyDates: null,
            attentionLeads: null,
            inventory: null,
            chart: null,
            alerts: [],
          };
        const commissionsAvailable =
          can("commissions.read") &&
          (await tenantFeature(c, p.companyId!, "commissions"));
        const advancedAvailable =
          (can("leads.read") || can("routing.read")) &&
          (await tenantFeature(c, p.companyId!, "routing_adv"));
        result.features = {
          commissions: commissionsAvailable,
          routingAdvanced: advancedAvailable,
        };
        const alert = (id: string, count: number, route: string) => {
          if (count) result.alerts.push({ id, count, route });
        };
        const brokerage =
          (p.company?.type ?? p.workspace?.company.type) === "brokerage";
        // A brokerage's open pipeline is its EOIs and reservations.
        if (can("pipeline.read") && brokerage)
          result.metrics.pipeline = (
            await c.query(
              "SELECT coalesce(sum(d.unit_value_minor),0)::text AS \"saleValueMinor\",count(*)::int AS \"saleCount\",0 AS \"leaseCount\",count(*) FILTER(WHERE d.status='eoi')::int AS \"eoiCount\",coalesce(sum(d.unit_value_minor) FILTER(WHERE d.status='eoi'),0)::text AS \"eoiValueMinor\",count(*) FILTER(WHERE d.status='reservation')::int AS \"reservedCount\",coalesce(sum(d.unit_value_minor) FILTER(WHERE d.status='reservation'),0)::text AS \"reservedValueMinor\" FROM tenant.brokerage_deals d LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id WHERE d.company_id=$1 AND d.status IN ('eoi','reservation') AND d.approval_status<>'rejected' AND ($3::uuid[] IS NULL OR d.agent_id=ANY($3::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
              params,
            )
          ).rows[0];
        else if (can("pipeline.read"))
          result.metrics.pipeline = (
            await c.query(
              "SELECT coalesce(sum(o.value_minor) FILTER(WHERE o.deal_type='sale'),0)::text AS \"saleValueMinor\",count(*) FILTER(WHERE o.deal_type='sale')::int AS \"saleCount\",count(*) FILTER(WHERE o.deal_type='lease')::int AS \"leaseCount\" FROM tenant.opportunities o JOIN tenant.leads l ON l.company_id=o.company_id AND l.id=o.lead_id WHERE o.company_id=$1 AND l.archived_at IS NULL AND l.stage NOT IN ('won','lost','unqualified') AND ($3::uuid[] IS NULL OR l.owner_user_id=ANY($3::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
              params,
            )
          ).rows[0];
        if (can("leads.read")) {
          result.metrics.newLeads7d = (
            await c.query(
              "SELECT count(*)::int AS n FROM tenant.leads l WHERE l.company_id=$1 AND l.created_at>=(($3::date-6)::timestamp AT TIME ZONE 'Africa/Cairo') AND l.created_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo') AND ($4::uuid[] IS NULL OR l.owner_user_id=ANY($4::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
              dated,
            )
          ).rows[0].n;
          if (advancedAvailable) {
            const scope =
              "l.company_id=$1 AND l.archived_at IS NULL AND l.stage NOT IN ('won','lost','unqualified') AND " +
              NOT_CONTACTED_SQL +
              " AND r.active AND r.archived_at IS NULL AND r.sla_minutes>0 AND l.assigned_at+make_interval(mins=>r.sla_minutes)<=now() AND ($3::uuid[] IS NULL OR l.owner_user_id=ANY($3::uuid[])) AND ($2::text IS NULL OR l.segment=$2)";
            const count = (
              await c.query(
                "SELECT count(*)::int AS n FROM tenant.leads l JOIN tenant.routing_rules r ON r.company_id=l.company_id AND r.id=l.routing_rule_id WHERE " +
                  scope,
                params,
              )
            ).rows[0].n;
            alert("first-contact", count, "/company/leads");
            result.attentionLeads = (
              await c.query(
                "SELECT l.id,l.public_id AS reference,l.name,l.routing_attempts AS attempts FROM tenant.leads l JOIN tenant.routing_rules r ON r.company_id=l.company_id AND r.id=l.routing_rule_id WHERE " +
                  scope +
                  " ORDER BY l.assigned_at,l.id LIMIT 5",
                params,
              )
            ).rows;
          }
        }
        if (can("tasks.read")) {
          const scope =
            "t.company_id=$1 AND t.status='open' AND ($4::uuid[] IS NULL OR t.assignee_id=ANY($4::uuid[])) AND ($2::text IS NULL OR l.segment=$2)";
          result.todayTasks = (
            await c.query(
              'SELECT t.id,t.title,t.priority,t.lead_id AS "leadId",u.name AS assignee FROM tenant.tasks t LEFT JOIN tenant.leads l ON l.company_id=t.company_id AND l.id=t.lead_id LEFT JOIN tenant.users u ON u.company_id=t.company_id AND u.id=t.assignee_id WHERE ' +
                scope +
                " AND t.due_date=$3::date ORDER BY CASE t.priority WHEN 'high' THEN 0 WHEN 'med' THEN 1 ELSE 2 END,t.created_at,t.id LIMIT 8",
              dated,
            )
          ).rows;
          result.metrics.todayTasks = (
            await c.query(
              "SELECT count(*)::int AS n FROM tenant.tasks t LEFT JOIN tenant.leads l ON l.company_id=t.company_id AND l.id=t.lead_id WHERE " +
                scope +
                " AND t.due_date=$3::date",
              dated,
            )
          ).rows[0].n;
          alert(
            "overdue-tasks",
            (
              await c.query(
                "SELECT count(*)::int AS n FROM tenant.tasks t LEFT JOIN tenant.leads l ON l.company_id=t.company_id AND l.id=t.lead_id WHERE " +
                  scope +
                  " AND t.due_date<$3::date",
                dated,
              )
            ).rows[0].n,
            "/company/tasks",
          );
        }
        if (can("contracts.read")) {
          result.keyDates = (
            await c.query(
              "SELECT ct.id,ct.public_id AS reference,ct.title,ct.value_minor::text AS \"valueMinor\",ct.key_date::text AS date,ct.status,u.name AS owner FROM tenant.contracts ct JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id LEFT JOIN tenant.users u ON u.company_id=ct.company_id AND u.id=ct.owner_id WHERE ct.company_id=$1 AND ct.status<>'void' AND ct.key_date BETWEEN $3::date AND $3::date+14 AND ($4::uuid[] IS NULL OR ct.owner_id=ANY($4::uuid[])) AND ($2::text IS NULL OR l.segment=$2) ORDER BY ct.key_date,ct.id LIMIT 8",
              dated,
            )
          ).rows;
          alert(
            "missing-evidence",
            (
              await c.query(
                "SELECT count(*)::int AS n FROM tenant.contracts ct JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id WHERE ct.company_id=$1 AND ct.status IN ('draft','sent') AND ($4::uuid[] IS NULL OR ct.owner_id=ANY($4::uuid[])) AND ($2::text IS NULL OR l.segment=$2) AND EXISTS(SELECT 1 FROM tenant.contract_requirements r LEFT JOIN tenant.documents d ON d.company_id=r.company_id AND d.id=r.document_id WHERE r.company_id=ct.company_id AND r.contract_id=ct.id AND r.required AND (d.id IS NULL OR d.archived_at IS NOT NULL OR d.expires_date<$3::date))",
                dated,
              )
            ).rows[0].n,
            "/company/contracts",
          );
        }
        if (brokerage && can("leads.read"))
          result.metrics.paidCommissionMtd = (
            await c.query(
              "SELECT coalesce(sum(e.amount_minor),0)::text AS amount FROM tenant.deal_commission_entries e JOIN tenant.brokerage_deals d ON d.company_id=e.company_id AND d.id=e.deal_id LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id WHERE e.company_id=$1 AND (e.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN date_trunc('month',$3::date)::date AND $3::date AND ($4::uuid[] IS NULL OR e.user_id=ANY($4::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
              dated,
            )
          ).rows[0].amount;
        if (commissionsAvailable && !brokerage) {
          result.metrics.paidCommissionMtd = (
            await c.query(
              "SELECT coalesce(sum(m.gross_minor),0)::text AS amount FROM tenant.commissions m JOIN tenant.contracts ct ON ct.company_id=m.company_id AND ct.id=m.contract_id JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id WHERE m.company_id=$1 AND m.status='paid' AND m.paid_date BETWEEN date_trunc('month',$3::date)::date AND $3::date AND ($4::uuid[] IS NULL OR ct.owner_id=ANY($4::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
              dated,
            )
          ).rows[0].amount;
          alert(
            "payable-commissions",
            (
              await c.query(
                "SELECT count(*)::int AS n FROM tenant.commissions m JOIN tenant.contracts ct ON ct.company_id=m.company_id AND ct.id=m.contract_id JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id WHERE m.company_id=$1 AND m.status='payable' AND ($3::uuid[] IS NULL OR ct.owner_id=ANY($3::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
                params,
              )
            ).rows[0].n,
            "/company/commissions",
          );
        }
        if (can("reservations.read"))
          alert(
            "expiring-reservations",
            (
              await c.query(
                "SELECT count(*)::int AS n FROM tenant.reservations r JOIN tenant.leads l ON l.company_id=r.company_id AND l.id=r.lead_id WHERE r.company_id=$1 AND r.status IN ('hold','reserved') AND r.expires_at>now() AND r.expires_at<=now()+interval '24 hours' AND ($3::uuid[] IS NULL OR r.assignee_id=ANY($3::uuid[])) AND ($2::text IS NULL OR l.segment=$2)",
                params,
              )
            ).rows[0].n,
            "/company/reservations",
          );
        // The brokerage app's Today screen: pipeline by lead status, comparisons
        // with the previous period, per-person counts and team standings.
        if (brokerage && can("leads.read"))
          result.home = await this.home(c, p, dated);
        if (can("units.read")) {
          const rows = (
            await c.query(
              "SELECT status,count(*)::int AS n FROM tenant.inventory_units WHERE company_id=$1 AND archived_at IS NULL GROUP BY status",
              [p.companyId],
            )
          ).rows;
          result.inventory = Object.fromEntries(
            ["available", "hold", "reserved", "under_contract", "sold"].map(
              (k) => [k, rows.find((r) => r.status === k)?.n ?? 0],
            ),
          );
        }
        if (can("projects.read"))
          result.metrics.projects = (
            await c.query(
              "SELECT count(*)::int AS n FROM tenant.projects WHERE company_id=$1 AND archived_at IS NULL",
              [p.companyId],
            )
          ).rows[0].n;
        if (can("routing.read")) {
          result.worker = {
            healthy: !!worker?.healthy,
            lastSeenAt: worker?.seen_at
              ? new Date(worker.seen_at).toISOString()
              : null,
          };
          const enabled = (
            await c.query(
              "SELECT count(*)::int AS n FROM tenant.routing_rules WHERE company_id=$1 AND active AND archived_at IS NULL AND sla_minutes>0",
              [p.companyId],
            )
          ).rows[0].n;
          if (advancedAvailable && enabled && !worker?.healthy)
            alert("routing-worker", 1, "/company/lead-routing");
        }
        if (can("reports.read")) {
          const report = await this.reports.read(
            c,
            p.companyId!,
            "quarter",
            segment,
            false,
            brokerage,
          );
          result.chart = report.volume;
          result.chartFrom = report.from;
        }
        return result;
      },
      true,
    );
  }

  private async home(c: any, p: Principal, dated: unknown[]) {
    const seg = "($2::text IS NULL OR l.segment=$2)";
    const open = `l.archived_at IS NULL AND l.brokerage_status IS NOT NULL AND l.brokerage_status NOT IN (${CLOSED})`;
    const one = async (sql: string, args = dated) =>
      (await c.query(sql, args)).rows[0];
    const leadPipeline = {
      byStatus: (
        await c.query(
          `SELECT l.brokerage_status AS status,count(*)::int AS count,coalesce(sum(l.budget_minor),0)::text AS "budgetMinor" FROM tenant.leads l WHERE l.company_id=$1 AND $3::date IS NOT NULL AND ${open} AND ($4::uuid[] IS NULL OR l.owner_user_id=ANY($4::uuid[])) AND ${seg} GROUP BY 1 ORDER BY 1`,
          dated,
        )
      ).rows,
      // Budget of the leads created in each of the last 8 weeks (oldest
      // first, the last one ends today): pipeline added, not a snapshot.
      addedWeekly: (
        await c.query(
          `SELECT (($3::date-6-7*w))::text AS "from",($3::date-7*w)::text AS "to",count(l.id)::int AS count,coalesce(sum(l.budget_minor),0)::text AS "budgetMinor" FROM generate_series(0,7) w LEFT JOIN tenant.leads l ON l.company_id=$1 AND l.created_at>=(($3::date-6-7*w)::timestamp AT TIME ZONE 'Africa/Cairo') AND l.created_at<(($3::date-7*w+1)::timestamp AT TIME ZONE 'Africa/Cairo') AND ($4::uuid[] IS NULL OR l.owner_user_id=ANY($4::uuid[])) AND ${seg} GROUP BY w ORDER BY w DESC`,
          dated,
        )
      ).rows,
      // Budget added this month to date vs the same days of last month.
      ...(await one(
        `SELECT coalesce(sum(l.budget_minor) FILTER(WHERE d>=${MONTH}),0)::text AS "addedMonthMinor",coalesce(sum(l.budget_minor) FILTER(WHERE d BETWEEN ${PREV} AND ${PREV_TO}),0)::text AS "addedPrevMonthMinor" FROM tenant.leads l,LATERAL (SELECT (l.created_at AT TIME ZONE 'Africa/Cairo')::date AS d) x WHERE l.company_id=$1 AND l.created_at>=((${PREV})::timestamp AT TIME ZONE 'Africa/Cairo') AND ($4::uuid[] IS NULL OR l.owner_user_id=ANY($4::uuid[])) AND ${seg}`,
      )),
    };
    const signedSql = (from: string, to: string) =>
      `SELECT count(*)::int AS count,coalesce(sum(d.unit_value_minor),0)::text AS "valueMinor" FROM tenant.brokerage_deals d LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id WHERE d.company_id=$1 AND d.status='contracted' AND d.approval_status='approved' AND (d.contracted_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN ${from} AND ${to} AND ($4::uuid[] IS NULL OR d.agent_id=ANY($4::uuid[])) AND ${seg}`;
    const home: any = {
      leadPipeline,
      signedMtd: await one(signedSql(MONTH, "$3::date")),
      signedPrevMonth: await one(signedSql(PREV, PREV_TO)),
      newLeadsPrev7d: (
        await one(
          `SELECT count(*)::int AS n FROM tenant.leads l WHERE l.company_id=$1 AND l.created_at>=(($3::date-13)::timestamp AT TIME ZONE 'Africa/Cairo') AND l.created_at<(($3::date-6)::timestamp AT TIME ZONE 'Africa/Cairo') AND ($4::uuid[] IS NULL OR l.owner_user_id=ANY($4::uuid[])) AND ${seg}`,
        )
      ).n,
      members: null,
      teams: null,
      topConsultants: null,
    };
    const ids = visibleUsers(p);
    // A leader's or manager's people, with what each has waiting.
    if (ids && ids.length > 1)
      home.members = (
        await c.query(
          `SELECT u.id,u.name,
            (SELECT count(*)::int FROM tenant.leads l WHERE l.company_id=u.company_id AND l.owner_user_id=u.id AND ${open} AND l.brokerage_status NOT IN ('eoi','reserved') AND ${seg} AND ${NOT_CONTACTED_SQL}) AS "toContact",
            (SELECT count(*)::int FROM tenant.tasks t LEFT JOIN tenant.leads l ON l.company_id=t.company_id AND l.id=t.lead_id WHERE t.company_id=u.company_id AND t.assignee_id=u.id AND t.status='open' AND t.due_date<$3::date AND ${seg}) AS "lateTasks",
            (SELECT count(*)::int FROM tenant.brokerage_deals d LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id WHERE d.company_id=u.company_id AND d.agent_id=u.id AND d.status IN ('eoi','reservation') AND d.approval_status<>'rejected' AND ${seg}) AS "openDeals"
           FROM tenant.users u WHERE u.company_id=$1 AND u.id=ANY($4::uuid[]) AND u.deleted_at IS NULL ORDER BY u.name,u.id`,
          dated,
        )
      ).rows;
    // Company-wide roles: teams and consultants ranked by this quarter's
    // approved contracts, with reservations still open.
    if (!ids) {
      const quarter = [dated[0], dated[1], dated[2]];
      const won = `d.status='contracted' AND d.approval_status='approved' AND (d.contracted_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN date_trunc('quarter',$3::date)::date AND $3::date`;
      const held = `d.status='reservation' AND d.approval_status<>'rejected'`;
      const deals = `tenant.brokerage_deals d LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id`;
      home.teams = (
        await c.query(
          `SELECT t.id,t.name,lu.name AS leader,(SELECT count(*)::int FROM tenant.users m WHERE m.company_id=t.company_id AND m.team_id=t.id AND m.deleted_at IS NULL) AS members,
            coalesce(sum(d.unit_value_minor) FILTER(WHERE ${won}),0)::text AS "signedMinor",count(d.id) FILTER(WHERE ${won})::int AS signed,
            coalesce(sum(d.unit_value_minor) FILTER(WHERE ${held}),0)::text AS "reservedMinor",count(d.id) FILTER(WHERE ${held})::int AS reserved
           FROM tenant.teams t LEFT JOIN tenant.users lu ON lu.company_id=t.company_id AND lu.id=t.lead_user_id
           LEFT JOIN tenant.users u ON u.company_id=t.company_id AND u.team_id=t.id
           LEFT JOIN ${deals} ON d.company_id=u.company_id AND d.agent_id=u.id AND ${seg}
           WHERE t.company_id=$1 GROUP BY t.id,t.name,lu.name ORDER BY sum(d.unit_value_minor) FILTER(WHERE ${won} OR ${held}) DESC NULLS LAST,t.name`,
          quarter,
        )
      ).rows;
      home.topConsultants = (
        await c.query(
          `SELECT u.id,u.name,tm.name AS team,count(*)::int AS signed,sum(d.unit_value_minor)::text AS "signedMinor" FROM ${deals} JOIN tenant.users u ON u.company_id=d.company_id AND u.id=d.agent_id LEFT JOIN tenant.teams tm ON tm.company_id=u.company_id AND tm.id=u.team_id WHERE d.company_id=$1 AND ${won} AND ${seg} GROUP BY u.id,u.name,tm.name ORDER BY sum(d.unit_value_minor) DESC,u.name LIMIT 3`,
          quarter,
        )
      ).rows;
    }
    return home;
  }
}
