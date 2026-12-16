import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import type { Principal } from "../../../common/auth/access.js";
import { TEAM_MEMBER_ROLES } from "../../../common/auth/company-roles.js";
import {
  COLD_OPEN,
  COLD_TOUCHED,
} from "../../administration/team/company-insights/company-cold-calls.js";
import { DailyReportService } from "./daily-report.service.js";

/** Lead statuses that mean the lead was lost (a brokerage records no other reason). */
export const LOST_STATUSES = [
  "low_budget",
  "non_potential",
  "closed_outside",
  "wrong_number",
];
/** Funnel steps after "Leads": brokerage statuses, or office/developer stages. */
const BROKERAGE_STEPS = [
  "meeting_scheduled",
  "meeting_done",
  "eoi",
  "reserved",
  "closed_deal",
];
const STAGE_STEPS = ["contacted", "qualified", "viewing", "offer", "contract", "won"];
const rank = (steps: string[], expr: string) =>
  `(CASE ${expr} ${steps.map((s, i) => `WHEN '${s}' THEN ${i + 1}`).join(" ")} ELSE 0 END)`;

export const PERIOD_FIELDS = [
  // cold calls
  "asg",
  "wk",
  "nw",
  "cbd",
  "calls",
  "reached",
  "moved",
  "into",
  "pulls",
  "pulled",
  // leads and sales
  "newl",
  "openl",
  "won",
  "lost",
  "pipe",
  "signed",
  "signedDeals",
  "tOpen",
  "tOver",
  "tDone",
  "leadCalls",
  "ocb",
] as const;
type Field = (typeof PERIOD_FIELDS)[number];
/** Money fields are exact minor units, as strings. */
const MONEY: Field[] = ["pipe", "signed"];
type Row = Record<Field, number | string>;
const empty = (): Row =>
  Object.fromEntries(
    PERIOD_FIELDS.map((k) => [k, MONEY.includes(k) ? "0" : 0]),
  ) as Row;
function add(rows: Row[]) {
  const t = empty();
  for (const r of rows)
    for (const k of PERIOD_FIELDS)
      t[k] = MONEY.includes(k)
        ? (BigInt(t[k] as string) + BigInt((r[k] as string) ?? "0")).toString()
        : (t[k] as number) + ((r[k] as number) ?? 0);
  return t;
}

const FROM = "($2::date::timestamp AT TIME ZONE 'Africa/Cairo')";
const TO = "(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')";
const SEG = "($4::text IS NULL OR l.segment=$4)";
const LEAD_OPEN =
  "l.archived_at IS NULL AND l.stage NOT IN ('won','lost','unqualified') AND coalesce(l.brokerage_status,'') NOT IN ('closed_deal','closed_outside','non_potential','low_budget','wrong_number')";

@Injectable()
export class PeriodReportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly daily: DailyReportService,
  ) {}

  async period(
    p: Principal,
    q: {
      from?: string;
      to?: string;
      teamId?: string;
      agentId?: string;
      segment?: string;
    },
  ) {
    const scope = await this.daily.scope(p);
    const brokerage =
      (p.company?.type ?? p.workspace?.company.type) === "brokerage";
    return this.db.tenant(
      p.companyId!,
      async (c) => {
        const clock = (
          await c.query(
            "SELECT now() AS at,(now() AT TIME ZONE 'Africa/Cairo')::date::text AS today,((now() AT TIME ZONE 'Africa/Cairo')::date-29)::text AS month",
          )
        ).rows[0];
        const to = q.to ?? clock.today;
        const from = q.from ?? (q.to ? to : clock.month);
        if (to > clock.today)
          throw new BadRequestException("The dates can't be in the future");
        if (from > to)
          throw new BadRequestException("The start date is after the end date");
        const span = (Date.parse(to) - Date.parse(from)) / 86400000;
        if (span > 366)
          throw new BadRequestException("Pick a range of one year or less");

        const groups = (
          await c.query(
            'SELECT id,name,lead_user_id AS "leaderId" FROM tenant.teams WHERE company_id=$1 ORDER BY name,id',
            [p.companyId],
          )
        ).rows;
        let teamId = q.teamId ?? null;
        if (!scope.company) {
          const own = groups.find((g: any) => g.leaderId === p.id);
          if (!own)
            throw new NotFoundException(
              "No team assigned. Ask your company admin to assign a team.",
            );
          teamId = own.id;
        } else if (teamId && !groups.some((g: any) => g.id === teamId))
          throw new NotFoundException("Team not found");
        const people = (
          await c.query(
            `SELECT u.id,u.name,u.team_id AS "teamId",r.key AS role
             FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id
             WHERE u.company_id=$1 AND u.identity_pool='company_user' AND u.deleted_at IS NULL`,
            [p.companyId],
          )
        ).rows;

        const args = [p.companyId, from, to, q.segment ?? null];
        const per = async (sql: string, a: unknown[] = args) =>
          (await c.query(sql, a)).rows as Array<Record<string, any>>;
        const todayEnd = `((now() AT TIME ZONE 'Africa/Cairo')::date+1)::timestamp AT TIME ZONE 'Africa/Cairo'`;
        const signedSrc = brokerage
          ? {
              from: "tenant.brokerage_deals ct LEFT JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id",
              where:
                "ct.company_id=$1 AND ct.status='contracted' AND ct.approval_status='approved'",
              date: "(ct.contracted_at AT TIME ZONE 'Africa/Cairo')::date",
              value: "ct.unit_value_minor",
              owner: "ct.agent_id",
            }
          : {
              from: "tenant.contracts ct JOIN tenant.leads l ON l.company_id=ct.company_id AND l.id=ct.lead_id",
              where: "ct.company_id=$1 AND ct.status='signed' AND ct.type='sale'",
              date: "ct.signed_date",
              value: "ct.value_minor",
              owner: "ct.owner_id",
            };
        const lostWhere = brokerage
          ? `EXISTS(SELECT 1 FROM tenant.lead_activities a WHERE a.company_id=l.company_id AND a.lead_id=l.id
               AND a.kind LIKE 'lead.status_changed%' AND a.details->>'to'=ANY($5::text[])
               AND a.created_at>=${FROM} AND a.created_at<${TO})`
          : `l.stage='lost' AND l.stage_changed_at>=${FROM} AND l.stage_changed_at<${TO}`;
        const [
          coldQ,
          coldW,
          pulls,
          leadsNow,
          leadsNew,
          lost,
          won,
          pipe,
          signed,
          tasks,
          leadCalls,
          overdue,
        ] = await Promise.all([
          per(
            `SELECT cc.owner_user_id AS id,count(*)::int AS asg,
              count(*) FILTER(WHERE ${COLD_TOUCHED})::int AS wk,
              count(*) FILTER(WHERE NOT ${COLD_TOUCHED})::int AS nw,
              count(*) FILTER(WHERE cc.follow_up_at<${todayEnd})::int AS cbd
             FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.owner_user_id IS NOT NULL AND ${COLD_OPEN} GROUP BY 1`,
            [p.companyId],
          ),
          per(
            `SELECT actor_id AS id,count(*) FILTER(WHERE kind='call')::int AS calls,
              count(*) FILTER(WHERE kind='call' AND outcome IN ('answered','whatsapp','interested','callback','not_interested','closed_outside'))::int AS reached,
              count(*) FILTER(WHERE kind='pipeline_status' AND coalesce(details->>'from','')='')::int AS moved,
              count(*) FILTER(WHERE kind='converted')::int AS into
             FROM tenant.cold_call_activities WHERE company_id=$1 AND actor_id IS NOT NULL
              AND kind IN ('call','pipeline_status','converted') AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
            args.slice(0, 3),
          ),
          per(
            `SELECT user_id AS id,count(*)::int AS pulls,coalesce(sum(cardinality(cold_call_ids)),0)::int AS pulled
             FROM tenant.cold_call_pulls WHERE company_id=$1 AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
            args.slice(0, 3),
          ),
          per(
            `SELECT l.owner_user_id AS id,count(*)::int AS openl FROM tenant.leads l
             WHERE l.company_id=$1 AND l.owner_user_id IS NOT NULL AND ${LEAD_OPEN} AND ($2::text IS NULL OR l.segment=$2) GROUP BY 1`,
            [p.companyId, q.segment ?? null],
          ),
          per(
            `SELECT l.owner_user_id AS id,count(*)::int AS newl FROM tenant.leads l
             WHERE l.company_id=$1 AND l.owner_user_id IS NOT NULL AND l.archived_at IS NULL AND ${SEG}
              AND coalesce(l.assigned_at,l.created_at)>=${FROM} AND coalesce(l.assigned_at,l.created_at)<${TO} GROUP BY 1`,
          ),
          per(
            `SELECT l.owner_user_id AS id,count(*)::int AS lost FROM tenant.leads l
             WHERE l.company_id=$1 AND l.owner_user_id IS NOT NULL AND ${SEG} AND ${lostWhere} GROUP BY 1`,
            brokerage ? [...args, LOST_STATUSES] : args,
          ),
          brokerage
            ? Promise.resolve([] as Array<Record<string, any>>)
            : per(
                `SELECT l.owner_user_id AS id,count(*)::int AS won FROM tenant.leads l
                 WHERE l.company_id=$1 AND l.owner_user_id IS NOT NULL AND ${SEG}
                  AND l.stage='won' AND l.stage_changed_at>=${FROM} AND l.stage_changed_at<${TO} GROUP BY 1`,
              ),
          brokerage
            ? per(
                `SELECT d.agent_id AS id,coalesce(sum(d.unit_value_minor),0)::text AS pipe FROM tenant.brokerage_deals d
                 LEFT JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id
                 WHERE d.company_id=$1 AND d.status IN ('eoi','reservation') AND d.approval_status<>'rejected' AND ($2::text IS NULL OR l.segment=$2) GROUP BY 1`,
                [p.companyId, q.segment ?? null],
              )
            : per(
                `SELECT l.owner_user_id AS id,coalesce(sum(o.value_minor),0)::text AS pipe FROM tenant.leads l
                 JOIN tenant.opportunities o ON o.company_id=l.company_id AND o.lead_id=l.id
                 WHERE l.company_id=$1 AND l.owner_user_id IS NOT NULL AND ${LEAD_OPEN} AND o.deal_type='sale' AND ($2::text IS NULL OR l.segment=$2) GROUP BY 1`,
                [p.companyId, q.segment ?? null],
              ),
          per(
            `SELECT ${signedSrc.owner} AS id,coalesce(sum(${signedSrc.value}),0)::text AS signed,count(*)::int AS "signedDeals"
             FROM ${signedSrc.from} WHERE ${signedSrc.where} AND ${signedSrc.date} BETWEEN $2::date AND $3::date AND ${SEG} GROUP BY 1`,
          ),
          per(
            `SELECT assignee_id AS id,count(*) FILTER(WHERE status='open')::int AS "tOpen",
              count(*) FILTER(WHERE status='open' AND due_date<(now() AT TIME ZONE 'Africa/Cairo')::date)::int AS "tOver",
              count(*) FILTER(WHERE status='done' AND completed_at>=${FROM} AND completed_at<${TO})::int AS "tDone"
             FROM tenant.tasks WHERE company_id=$1 AND assignee_id IS NOT NULL GROUP BY 1`,
            args.slice(0, 3),
          ),
          per(
            `SELECT actor_id AS id,count(*)::int AS "leadCalls" FROM tenant.lead_activities
             WHERE company_id=$1 AND actor_id IS NOT NULL AND kind='lead.call_logged' AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
            args.slice(0, 3),
          ),
          per(
            `SELECT id,sum(n)::int AS ocb FROM (
               SELECT assignee_id AS id,count(*) AS n FROM tenant.tasks
                WHERE company_id=$1 AND status='open' AND lead_id IS NOT NULL AND due_date<(now() AT TIME ZONE 'Africa/Cairo')::date GROUP BY 1
               UNION ALL
               SELECT cc.owner_user_id,count(*) FROM tenant.cold_calls cc
                WHERE cc.company_id=$1 AND cc.owner_user_id IS NOT NULL AND ${COLD_OPEN} AND cc.follow_up_at<now() GROUP BY 1
             ) x WHERE id IS NOT NULL GROUP BY 1`,
            [p.companyId],
          ),
        ]);
        // A brokerage lead is won when its deal is contracted and approved.
        const wonRows = brokerage
          ? signed.map((r) => ({ id: r.id, won: r.signedDeals }))
          : won;
        const pick = (rows: Array<Record<string, any>>, id: string) =>
          rows.find((r) => r.id === id) ?? {};
        const all = people.map((u: any) => {
          const r = empty();
          for (const src of [
            coldQ,
            coldW,
            pulls,
            leadsNow,
            leadsNew,
            lost,
            wonRows,
            pipe,
            signed,
            tasks,
            leadCalls,
            overdue,
          ]) {
            const s = pick(src, u.id);
            for (const k of PERIOD_FIELDS) if (s[k] !== undefined) r[k] = s[k];
          }
          return {
            id: u.id as string,
            name: u.name as string,
            teamId: (u.teamId as string | null) ?? null,
            role: u.role as string,
            ...r,
          };
        });
        const isSeller = (a: (typeof all)[number]) =>
          (TEAM_MEMBER_ROLES as readonly string[]).includes(a.role);
        const busy = (a: (typeof all)[number]) =>
          PERIOD_FIELDS.some((k) => a[k] !== 0 && a[k] !== "0");
        let agents = all.filter((a) => isSeller(a) || busy(a));
        if (teamId) agents = agents.filter((a) => a.teamId === teamId);
        if (q.agentId) agents = agents.filter((a) => a.id === q.agentId);
        const ids = agents.map((a) => a.id);
        // Company-wide with no team/agent filter: also count work with no owner.
        const whole = scope.company && !teamId && !q.agentId;
        const inScope = (col: string, n: number) =>
          `($${n}::boolean OR ${col}=ANY($${n + 1}::uuid[]))`;

        const statuses = (
          await c.query(
            `SELECT ${brokerage ? "coalesce(l.brokerage_status,'new_lead')" : "l.stage"} AS status,count(*)::int AS n
             FROM tenant.leads l WHERE l.company_id=$1 AND l.archived_at IS NULL AND ($2::text IS NULL OR l.segment=$2)
              AND ${inScope("l.owner_user_id", 3)} GROUP BY 1 ORDER BY 2 DESC`,
            [p.companyId, q.segment ?? null, whole, ids],
          )
        ).rows;
        const steps = brokerage ? BROKERAGE_STEPS : STAGE_STEPS;
        const current = brokerage ? "c.brokerage_status" : "c.stage";
        const funnelRow = (
          await c.query(
            `WITH cohort AS (
               SELECT l.id,l.brokerage_status,l.stage FROM tenant.leads l
               WHERE l.company_id=$1 AND ${SEG} AND l.created_at>=${FROM} AND l.created_at<${TO} AND ${inScope("l.owner_user_id", 5)}
             ), r AS (
               SELECT greatest(${rank(steps, current)},coalesce((SELECT max(${rank(steps, "a.details->>'to'")}) FROM tenant.lead_activities a
                 WHERE a.company_id=$1 AND a.lead_id=c.id AND a.kind ${brokerage ? "LIKE 'lead.status_changed%'" : "='lead.stage_changed'"}),0)) AS k
               FROM cohort c
             )
             SELECT count(*)::int AS total,${steps.map((_, i) => `count(*) FILTER(WHERE k>=${i + 1})::int AS s${i + 1}`).join(",")} FROM r`,
            [...args, whole, ids],
          )
        ).rows[0];
        const funnel = [
          { key: "leads", count: funnelRow.total as number },
          ...steps.map((key, i) => ({ key, count: funnelRow["s" + (i + 1)] as number })),
        ];
        const months = (
          await c.query(
            `WITH m AS (SELECT generate_series(date_trunc('month',(now() AT TIME ZONE 'Africa/Cairo')::date)-interval '5 months',date_trunc('month',(now() AT TIME ZONE 'Africa/Cairo')::date),interval '1 month')::date AS month)
             SELECT to_char(m.month,'YYYY-MM') AS month,
              coalesce(sum(${signedSrc.value}) FILTER(WHERE coalesce(l.segment,'res')='res'),0)::text AS res,
              coalesce(sum(${signedSrc.value}) FILTER(WHERE l.segment='com'),0)::text AS com
             FROM m LEFT JOIN (${signedSrc.from}) ON ${signedSrc.where} AND date_trunc('month',${signedSrc.date})=m.month
              AND ($2::text IS NULL OR l.segment=$2) AND ${inScope(signedSrc.owner, 3)}
             GROUP BY m.month ORDER BY m.month`,
            [p.companyId, q.segment ?? null, whole, ids],
          )
        ).rows;
        const outcomes = (
          await c.query(
            `SELECT outcome,count(*)::int AS n FROM tenant.cold_call_activities
             WHERE company_id=$1 AND kind='call' AND outcome IS NOT NULL AND created_at>=${FROM} AND created_at<${TO}
              AND ${inScope("actor_id", 4)} GROUP BY 1 ORDER BY 2 DESC`,
            [...args.slice(0, 3), whole, ids],
          )
        ).rows;
        // Waiting cold calls: company-wide, not distributed or returned; for a
        // team, the untouched ones still in its Team Leader's queue.
        const leaderId = teamId
          ? groups.find((g: any) => g.id === teamId)?.leaderId ?? null
          : null;
        const waiting = (
          await c.query(
            `SELECT count(*) FILTER(WHERE $2::boolean AND (cc.owner_user_id IS NULL OR cc.returned_at IS NOT NULL))::int
                + count(*) FILTER(WHERE NOT $2::boolean AND cc.owner_user_id=$3 AND cc.returned_at IS NULL AND NOT ${COLD_TOUCHED})::int AS waiting,
              count(*) FILTER(WHERE $2::boolean AND cc.returned_at IS NOT NULL)::int AS returned
             FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND ${COLD_OPEN.replace("cc.returned_at IS NULL", "true")}`,
            [p.companyId, whole, leaderId],
          )
        ).rows[0];
        const unassigned = whole
          ? (
              await c.query(
                `SELECT l.id,l.public_id AS reference,l.name,l.source,l.created_at AS "createdAt",count(*) OVER()::int AS total
                 FROM tenant.leads l WHERE l.company_id=$1 AND l.owner_user_id IS NULL AND ${LEAD_OPEN} AND ($2::text IS NULL OR l.segment=$2)
                 ORDER BY l.created_at,l.id LIMIT 8`,
                [p.companyId, q.segment ?? null],
              )
            ).rows
          : [];
        const unassignedOldest = unassigned[0]?.createdAt ?? null;
        const pullEnabled = !!(
          await c.query(
            "SELECT coalesce(bool_or(pull_enabled),false) AS on FROM tenant.cold_call_settings WHERE company_id=$1",
            [p.companyId],
          )
        ).rows[0].on;

        const teams = [
          ...groups.map((g: any) => ({
            id: g.id as string | null,
            name: g.name as string,
            leader: people.find((u: any) => u.id === g.leaderId)?.name ?? null,
          })),
          { id: null, name: "No team", leader: null },
        ]
          .filter((t) => !teamId || t.id === teamId)
          .map((t) => {
            const members = agents.filter((a) =>
              t.id === null
                ? !groups.some((g: any) => g.id === a.teamId)
                : a.teamId === t.id,
            );
            return { ...t, agents: members.length, ...add(members) };
          })
          .filter((t) => t.id !== null || t.agents > 0);
        return {
          from,
          to,
          today: clock.today,
          asOf: new Date(clock.at).toISOString(),
          timeZone: "Africa/Cairo",
          scope: scope.company ? "company" : "team",
          kind: brokerage ? "brokerage" : "stages",
          teamId,
          segment: q.segment ?? null,
          pullEnabled,
          summary: add(agents),
          agents,
          teams,
          sales: {
            statuses: statuses.map((r) => ({ status: r.status, count: r.n })),
            funnel,
            months,
            unassigned: {
              total: (unassigned[0]?.total as number) ?? 0,
              oldestAt: unassignedOldest,
              items: unassigned.map(({ total, ...r }) => r),
            },
          },
          cold: {
            outcomes: outcomes.map((r) => ({ outcome: r.outcome, count: r.n })),
            waiting: waiting.waiting as number,
            returned: waiting.returned as number,
          },
          filters: {
            teams: scope.company
              ? groups.map((g: any) => ({ id: g.id, name: g.name }))
              : [],
            agents: all
              .filter((a) => isSeller(a) && (!teamId || a.teamId === teamId))
              .map((a) => ({ id: a.id, name: a.name, teamId: a.teamId })),
          },
        };
      },
      true,
    );
  }
}
