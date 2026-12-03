import { Injectable, BadRequestException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../infrastructure/database/database.service.js";
import { TEAM_MEMBER_ROLES } from "../../common/auth/company-roles.js";
import { CALL_OUTCOMES } from "../sales/cold-calls/cold-calls.dto.js";
/** Every read here is scoped to one company_id and never writes -- the admin
 * can ask about any of their own agents or teams, never another company's. */
@Injectable()
export class AiChatToolsService {
  constructor(private readonly db: DatabaseService) {}
  /** Dispatches one model tool call by name; throws on an unknown tool or bad input. */
  async execute(companyId: string, name: string, input: Record<string, any>) {
    switch (name) {
      case "list_team_members":
        return this.listTeamMembers(companyId);
      case "agent_performance":
        return this.agentPerformance(
          companyId,
          typeof input.agentName === "string" ? input.agentName : undefined,
          Number.isInteger(input.days) ? input.days : undefined,
        );
      case "cold_calls_by_agent":
        return this.coldCallsByAgent(
          companyId,
          typeof input.agentName === "string" ? input.agentName : undefined,
          typeof input.date === "string" ? input.date : undefined,
        );
      case "last_sold_deal":
        return this.lastSoldDeal(companyId);
      case "team_sales_leaderboard":
        return this.teamSalesLeaderboard(
          companyId,
          Number.isInteger(input.days) ? input.days : undefined,
        );
      default:
        throw new BadRequestException("Unknown tool: " + name);
    }
  }
  private async resolveAgent(c: PoolClient, companyId: string, name: string) {
    const row = (
      await c.query(
        "SELECT id,name FROM tenant.users WHERE company_id=$1 AND deleted_at IS NULL AND name ILIKE $2 ORDER BY (lower(name)=lower($3)) DESC,name LIMIT 1",
        [companyId, "%" + name.replace(/[\\%_]/g, "\\$&") + "%", name],
      )
    ).rows[0];
    if (!row)
      throw new BadRequestException('No team member matches "' + name + '"');
    return row as { id: string; name: string };
  }
  async listTeamMembers(companyId: string) {
    return this.db.tenant(companyId, async (c) => {
      const rows = (
        await c.query(
          `SELECT u.id,u.name,r.key AS role,r.name AS "roleName",t.name AS "teamName",
            CASE WHEN u.deleted_at IS NOT NULL THEN 'deleted' ELSE u.status END AS status
           FROM tenant.users u
           JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id
           LEFT JOIN tenant.teams t ON t.company_id=u.company_id AND t.id=u.team_id
           WHERE u.company_id=$1 AND u.deleted_at IS NULL
           ORDER BY u.name`,
          [companyId],
        )
      ).rows;
      return rows.map((r) => ({
        ...r,
        isSalesRole: (TEAM_MEMBER_ROLES as readonly string[]).includes(r.role),
      }));
    });
  }
  /** Leads, signed sales, tasks and cold-call activity for one agent (or every
   * agent when none is named), over the trailing `days` (default 30). */
  async agentPerformance(
    companyId: string,
    agentName: string | undefined,
    days = 30,
  ) {
    return this.db.tenant(companyId, async (c) => {
      const agent = agentName
        ? await this.resolveAgent(c, companyId, agentName)
        : null;
      const clock = (
        await c.query(
          `SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text AS today,
            ((now() AT TIME ZONE 'Africa/Cairo')::date-($1::int-1))::text AS since`,
          [days],
        )
      ).rows[0];
      const args: any[] = [companyId, clock.since, clock.today];
      const agentFilter = agent ? " AND owner_id=$4" : "";
      if (agent) args.push(agent.id);
      const users = (
        await c.query(
          `SELECT u.id,u.name FROM tenant.users u WHERE u.company_id=$1 AND u.deleted_at IS NULL${
            agent ? " AND u.id=$2" : ""
          } ORDER BY u.name`,
          agent ? [companyId, agent.id] : [companyId],
        )
      ).rows;
      const leads = (
        await c.query(
          `SELECT l.owner_user_id AS id,count(*)::int AS leads,
            count(*) FILTER(WHERE l.stage='won' AND l.stage_changed_at>=($2::date::timestamp AT TIME ZONE 'Africa/Cairo') AND l.stage_changed_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo'))::int AS won,
            coalesce(sum(o.value_minor) FILTER(WHERE l.stage='won' AND o.deal_type='sale' AND l.stage_changed_at>=($2::date::timestamp AT TIME ZONE 'Africa/Cairo') AND l.stage_changed_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')),0)::text AS "wonSalesMinor"
           FROM tenant.leads l LEFT JOIN tenant.opportunities o ON o.company_id=l.company_id AND o.lead_id=l.id
           WHERE l.company_id=$1 AND l.archived_at IS NULL${agent ? " AND l.owner_user_id=$4" : ""}
           GROUP BY l.owner_user_id`,
          args,
        )
      ).rows;
      const contracts = (
        await c.query(
          `SELECT owner_id AS id,count(*)::int AS "signedContracts",coalesce(sum(value_minor),0)::text AS "signedSalesMinor"
           FROM tenant.contracts WHERE company_id=$1 AND type='sale' AND status='signed' AND signed_date BETWEEN $2::date AND $3::date${agentFilter}
           GROUP BY owner_id`,
          args,
        )
      ).rows;
      const cold = (
        await c.query(
          `SELECT actor_id AS id,count(*) FILTER(WHERE kind='call')::int AS calls,
            jsonb_build_object(${CALL_OUTCOMES.map((o) => `'${o}',count(*) FILTER(WHERE kind='call' AND outcome='${o}')::int`).join(",")}) AS outcomes
           FROM tenant.cold_call_activities
           WHERE company_id=$1 AND kind='call' AND created_at>=($2::date::timestamp AT TIME ZONE 'Africa/Cairo') AND created_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')${agent ? " AND actor_id=$4" : ""}
           GROUP BY actor_id`,
          args,
        )
      ).rows;
      const zero = {
        leads: 0,
        won: 0,
        wonSalesMinor: "0",
        signedContracts: 0,
        signedSalesMinor: "0",
        calls: 0,
        outcomes: Object.fromEntries(CALL_OUTCOMES.map((o) => [o, 0])),
      };
      return {
        from: clock.since,
        to: clock.today,
        agents: users.map((u) => ({
          ...zero,
          ...leads.find((r) => r.id === u.id),
          ...contracts.find((r) => r.id === u.id),
          ...cold.find((r) => r.id === u.id),
          id: u.id,
          name: u.name,
        })),
      };
    });
  }
  /** Cold calls logged by one agent (or the whole company) on one Cairo day,
   * default today. */
  async coldCallsByAgent(
    companyId: string,
    agentName: string | undefined,
    date: string | undefined,
  ) {
    return this.db.tenant(companyId, async (c) => {
      const agent = agentName
        ? await this.resolveAgent(c, companyId, agentName)
        : null;
      const day = (
        await c.query(
          "SELECT coalesce($1::date,(now() AT TIME ZONE 'Africa/Cairo')::date)::text AS day",
          [date ?? null],
        )
      ).rows[0].day;
      const rows = (
        await c.query(
          `SELECT u.id,u.name,count(a.id) FILTER(WHERE a.kind='call')::int AS calls,
            jsonb_build_object(${CALL_OUTCOMES.map((o) => `'${o}',count(*) FILTER(WHERE a.kind='call' AND a.outcome='${o}')::int`).join(",")}) AS outcomes
           FROM tenant.users u
           LEFT JOIN tenant.cold_call_activities a ON a.company_id=u.company_id AND a.actor_id=u.id
             AND a.created_at>=($3::date::timestamp AT TIME ZONE 'Africa/Cairo') AND a.created_at<(($3::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')
           WHERE u.company_id=$1 AND u.deleted_at IS NULL${agent ? " AND u.id=$2" : ""}
           GROUP BY u.id,u.name ORDER BY u.name`,
          [companyId, agent?.id ?? null, day],
        )
      ).rows;
      return { day, agents: rows };
    });
  }
  async lastSoldDeal(companyId: string) {
    return this.db.tenant(companyId, async (c) => {
      const row = (
        await c.query(
          `SELECT ct.id,ct.value_minor::text AS "valueMinor",ct.signed_date::text AS "signedDate",u.name AS "ownerName",ct.title->>'en' AS title
           FROM tenant.contracts ct LEFT JOIN tenant.users u ON u.company_id=ct.company_id AND u.id=ct.owner_id
           WHERE ct.company_id=$1 AND ct.type='sale' AND ct.status='signed'
           ORDER BY ct.signed_date DESC,ct.id DESC LIMIT 1`,
          [companyId],
        )
      ).rows[0];
      return row ?? null;
    });
  }
  /** Signed-sale totals per team over the trailing `days` (default 90, i.e.
   * roughly a quarter), with each team's own top agent by value. */
  async teamSalesLeaderboard(companyId: string, days = 90) {
    return this.db.tenant(companyId, async (c) => {
      const clock = (
        await c.query(
          `SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text AS today,
            ((now() AT TIME ZONE 'Africa/Cairo')::date-($1::int-1))::text AS since`,
          [days],
        )
      ).rows[0];
      const byAgent = (
        await c.query(
          `SELECT u.id,u.name,u.team_id AS "teamId",coalesce(t.name,'Unassigned') AS "teamName",
            count(ct.id)::int AS deals,coalesce(sum(ct.value_minor),0)::text AS "salesMinor"
           FROM tenant.users u
           LEFT JOIN tenant.teams t ON t.company_id=u.company_id AND t.id=u.team_id
           LEFT JOIN tenant.contracts ct ON ct.company_id=u.company_id AND ct.owner_id=u.id
             AND ct.type='sale' AND ct.status='signed' AND ct.signed_date BETWEEN $2::date AND $3::date
           WHERE u.company_id=$1 AND u.deleted_at IS NULL
           GROUP BY u.id,u.name,u.team_id,t.name`,
          [companyId, clock.since, clock.today],
        )
      ).rows;
      const teams = new Map<
        string,
        {
          teamId: string | null;
          teamName: string;
          deals: number;
          salesMinor: bigint;
          top: any;
        }
      >();
      for (const r of byAgent) {
        const key = r.teamId ?? "unassigned";
        const t =
          teams.get(key) ??
          teams
            .set(key, {
              teamId: r.teamId,
              teamName: r.teamName,
              deals: 0,
              salesMinor: 0n,
              top: null,
            })
            .get(key)!;
        t.deals += r.deals;
        t.salesMinor += BigInt(r.salesMinor);
        if (!t.top || BigInt(r.salesMinor) > BigInt(t.top.salesMinor))
          t.top = {
            id: r.id,
            name: r.name,
            salesMinor: r.salesMinor,
            deals: r.deals,
          };
      }
      return {
        from: clock.since,
        to: clock.today,
        teams: [...teams.values()]
          .map((t) => ({ ...t, salesMinor: t.salesMinor.toString() }))
          .sort((a, b) => Number(BigInt(b.salesMinor) - BigInt(a.salesMinor))),
      };
    });
  }
}
