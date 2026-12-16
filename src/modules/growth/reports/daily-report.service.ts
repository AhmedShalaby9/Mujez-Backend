import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { SalesService } from "../../sales/leads/sales.service.js";
import type { Principal } from "../../../common/auth/access.js";
import {
  TEAM_MEMBER_ROLES,
  isTeamLeadRole,
} from "../../../common/auth/company-roles.js";
import {
  COLD_OPEN,
  COLD_TOUCHED,
} from "../../administration/team/company-insights/company-cold-calls.js";

/** Lead activities that count as an agent working the lead. */
export const LEAD_ACTIONS = [
  "lead.call_logged",
  "lead.whatsapp_logged",
  "lead.email_logged",
  "lead.viewing_logged",
  "lead.note_added",
  "lead.status_changed",
  "lead.stage_changed",
];
/** Cold-call activities that count as an agent working the cold call. */
const COLD_ACTIONS = ["call", "note", "follow_up", "pipeline_status", "converted"];
const LEAD_HELD =
  "l.archived_at IS NULL AND l.stage NOT IN ('won','lost','unqualified') AND coalesce(l.brokerage_status,'') NOT IN ('closed_deal','closed_outside','non_potential','low_budget','wrong_number')";

export const DAILY_FIELDS = [
  "pulls",
  "pulled",
  "coldReceived",
  "coldHeld",
  "coldWorked",
  "coldUntouched",
  "coldActioned",
  "coldActions",
  "leadsReceived",
  "leadsHeld",
  "leadsWorked",
  "leadsUntouched",
  "leadsActioned",
  "leadActions",
  "overdueFollowUps",
  "calls",
  "reached",
  "interested",
  "intoLeads",
  "totalActions",
] as const;
type Field = (typeof DAILY_FIELDS)[number];
type Row = Record<Field, number>;
const empty = (): Row =>
  Object.fromEntries(DAILY_FIELDS.map((k) => [k, 0])) as Row;
function add(rows: Row[]) {
  const t = empty();
  for (const r of rows) for (const k of DAILY_FIELDS) t[k] += r[k];
  return t;
}

const FROM = "($2::date::timestamp AT TIME ZONE 'Africa/Cairo')";
const TO = "(($2::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')";

@Injectable()
export class DailyReportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}

  /** Company-wide for those with company reports; a Team Leader gets their own team. */
  async scope(p: Principal) {
    try {
      await this.sales.access(p, "reports.read");
      if (p.scope === "company") return { company: true as const };
    } catch (e) {
      if (!(e instanceof ForbiddenException)) throw e;
    }
    if (
      p.pool === "company_user" &&
      (p.roles ?? [p.role]).some((r) => isTeamLeadRole(r))
    ) {
      await this.sales.access(p, "leads.read");
      return { company: false as const };
    }
    throw new ForbiddenException();
  }

  async daily(
    p: Principal,
    q: { date?: string; teamId?: string; agentId?: string },
  ) {
    const scope = await this.scope(p);
    return this.db.tenant(
      p.companyId!,
      async (c) => {
        const clock = (
          await c.query(
            "SELECT now() AS at,(now() AT TIME ZONE 'Africa/Cairo')::date::text AS today",
          )
        ).rows[0];
        const date = q.date ?? clock.today;
        if (date > clock.today)
          throw new BadRequestException("The date can't be in the future");
        const groups = (
          await c.query(
            "SELECT id,name,lead_user_id AS \"leaderId\" FROM tenant.teams WHERE company_id=$1 ORDER BY name,id",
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
            `SELECT u.id,u.name,u.team_id AS "teamId",r.key AS role,u.status
             FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id
             WHERE u.company_id=$1 AND u.identity_pool='company_user' AND u.deleted_at IS NULL`,
            [p.companyId],
          )
        ).rows;
        const args = [p.companyId, date];
        const per = async (sql: string, a: unknown[] = args) =>
          (await c.query(sql, a)).rows as Array<Record<string, any>>;
        const [pulls, received, cold, coldDay, leads, leadDay, leadsIn, overdue] =
          await Promise.all([
            per(
              `SELECT user_id AS id,count(*)::int AS pulls,coalesce(sum(cardinality(cold_call_ids)),0)::int AS pulled
               FROM tenant.cold_call_pulls WHERE company_id=$1 AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
            ),
            per(
              `SELECT (details->>'ownerId')::uuid AS id,count(DISTINCT cold_call_id)::int AS "coldReceived"
               FROM tenant.cold_call_activities WHERE company_id=$1 AND kind='assigned'
                AND details->>'ownerId' ~ '^[0-9a-f-]{36}$' AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
            ),
            per(
              `SELECT cc.owner_user_id AS id,count(*)::int AS "coldHeld",
                count(*) FILTER(WHERE ${COLD_TOUCHED})::int AS "coldWorked",
                count(*) FILTER(WHERE NOT ${COLD_TOUCHED})::int AS "coldUntouched"
               FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.owner_user_id IS NOT NULL AND ${COLD_OPEN} GROUP BY 1`,
              [p.companyId],
            ),
            per(
              `SELECT actor_id AS id,count(DISTINCT cold_call_id)::int AS "coldActioned",count(*)::int AS "coldActions",
                count(*) FILTER(WHERE kind='call')::int AS calls,
                count(*) FILTER(WHERE kind='call' AND outcome IN ('answered','whatsapp','interested','callback','not_interested','closed_outside'))::int AS reached,
                count(*) FILTER(WHERE kind='call' AND outcome='interested')::int AS interested,
                count(*) FILTER(WHERE kind='converted' OR (kind='pipeline_status' AND coalesce(details->>'from','')=''))::int AS "intoLeads",
                max(created_at) AS last
               FROM tenant.cold_call_activities WHERE company_id=$1 AND actor_id IS NOT NULL AND kind=ANY($3::text[])
                AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
              [...args, COLD_ACTIONS],
            ),
            per(
              `SELECT l.owner_user_id AS id,count(*)::int AS "leadsHeld",
                count(*) FILTER(WHERE NOT x.touched)::int AS "leadsUntouched"
               FROM tenant.leads l CROSS JOIN LATERAL (SELECT EXISTS(
                 SELECT 1 FROM tenant.lead_activities a WHERE a.company_id=l.company_id AND a.lead_id=l.id
                  AND a.kind=ANY($2::text[]) AND a.created_at>=coalesce(l.assigned_at,l.created_at)) AS touched) x
               WHERE l.company_id=$1 AND l.owner_user_id IS NOT NULL AND ${LEAD_HELD} GROUP BY 1`,
              [p.companyId, LEAD_ACTIONS],
            ),
            per(
              `SELECT actor_id AS id,count(DISTINCT lead_id)::int AS "leadsActioned",count(*)::int AS "leadActions",max(created_at) AS last
               FROM tenant.lead_activities WHERE company_id=$1 AND actor_id IS NOT NULL AND kind=ANY($3::text[])
                AND created_at>=${FROM} AND created_at<${TO} GROUP BY 1`,
              [...args, LEAD_ACTIONS],
            ),
            per(
              `SELECT owner_user_id AS id,count(*)::int AS "leadsReceived" FROM tenant.leads l
               WHERE company_id=$1 AND owner_user_id IS NOT NULL AND archived_at IS NULL
                AND coalesce(assigned_at,created_at)>=${FROM} AND coalesce(assigned_at,created_at)<${TO} GROUP BY 1`,
            ),
            per(
              `SELECT id,sum(n)::int AS "overdueFollowUps" FROM (
                 SELECT assignee_id AS id,count(*) AS n FROM tenant.tasks
                  WHERE company_id=$1 AND status='open' AND lead_id IS NOT NULL AND due_date<$2::date GROUP BY 1
                 UNION ALL
                 SELECT cc.owner_user_id,count(*) FROM tenant.cold_calls cc
                  WHERE cc.company_id=$1 AND cc.owner_user_id IS NOT NULL AND ${COLD_OPEN} AND cc.follow_up_at<$3::timestamptz GROUP BY 1
               ) x WHERE id IS NOT NULL GROUP BY 1`,
              [p.companyId, clock.today, clock.at],
            ),
          ]);
        const pick = (rows: Array<Record<string, any>>, id: string) =>
          rows.find((r) => r.id === id) ?? {};
        const all = people.map((u: any) => {
          const cd = pick(coldDay, u.id),
            ld = pick(leadDay, u.id);
          const r: Row = { ...empty() };
          for (const src of [
            pick(pulls, u.id),
            pick(received, u.id),
            pick(cold, u.id),
            cd,
            pick(leads, u.id),
            ld,
            pick(leadsIn, u.id),
            pick(overdue, u.id),
          ])
            for (const k of DAILY_FIELDS)
              if (typeof src[k] === "number") r[k] = src[k];
          r.coldWorked = r.coldHeld - r.coldUntouched;
          r.leadsWorked = r.leadsHeld - r.leadsUntouched;
          r.totalActions = r.coldActions + r.leadActions;
          const last = [cd.last, ld.last]
            .filter(Boolean)
            .map((d: Date) => new Date(d).toISOString())
            .sort()
            .pop();
          return {
            id: u.id as string,
            name: u.name as string,
            teamId: (u.teamId as string | null) ?? null,
            role: u.role as string,
            ...r,
            lastActionAt: last ?? null,
          };
        });
        const isSeller = (a: (typeof all)[number]) =>
          (TEAM_MEMBER_ROLES as readonly string[]).includes(a.role);
        const busy = (a: (typeof all)[number]) =>
          DAILY_FIELDS.some((k) => a[k] > 0);
        let agents = all.filter((a) => isSeller(a) || busy(a));
        if (teamId) agents = agents.filter((a) => a.teamId === teamId);
        if (q.agentId) agents = agents.filter((a) => a.id === q.agentId);
        const ids = agents.map((a) => a.id);
        const hours = (
          await c.query(
            `SELECT h,count(*)::int AS n FROM (
               SELECT extract(hour FROM created_at AT TIME ZONE 'Africa/Cairo')::int AS h,actor_id FROM tenant.cold_call_activities
                WHERE company_id=$1 AND kind=ANY($3::text[]) AND created_at>=${FROM} AND created_at<${TO}
               UNION ALL
               SELECT extract(hour FROM created_at AT TIME ZONE 'Africa/Cairo')::int,actor_id FROM tenant.lead_activities
                WHERE company_id=$1 AND kind=ANY($4::text[]) AND created_at>=${FROM} AND created_at<${TO}
             ) a WHERE actor_id=ANY($5::uuid[]) GROUP BY h ORDER BY h`,
            [...args, COLD_ACTIONS, LEAD_ACTIONS, ids],
          )
        ).rows as Array<{ h: number; n: number }>;
        const teams = [
          ...groups.map((g: any) => ({ id: g.id as string | null, name: g.name as string })),
          { id: null, name: "No team" },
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
        const settings = (
          await c.query(
            "SELECT coalesce(bool_or(pull_enabled),false) AS on FROM tenant.cold_call_settings WHERE company_id=$1",
            [p.companyId],
          )
        ).rows[0];
        return {
          date,
          today: date === clock.today,
          asOf: new Date(clock.at).toISOString(),
          timeZone: "Africa/Cairo",
          scope: scope.company ? "company" : "team",
          teamId,
          pullEnabled: !!settings.on,
          summary: add(agents),
          hours: Array.from({ length: 24 }, (_, h) => ({
            hour: h,
            actions: hours.find((x) => x.h === h)?.n ?? 0,
          })),
          teams,
          agents,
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
