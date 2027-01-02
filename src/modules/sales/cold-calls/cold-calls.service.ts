import {
  teamOwnerWhere,
  reachOwnerWhere,
  filterTeams,
} from "../../../common/auth/team-filter.js";
import { canSee, visibleUsers } from "../../../common/auth/visibility.js";
import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import type { Principal } from "../../../common/auth/access.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { SalesService } from "../leads/sales.service.js";
import type { SalesQuery } from "../leads/leads.dto.js";
import {
  parseColdFile,
  inspectColdFile,
  coldMappings,
  type ColdFile,
} from "./cold-calls-file.js";
import type {
  ColdQuery,
  ColdImport,
  ColdPreview,
  ColdPipelineStatus,
  ColdCallLog,
  ColdNote,
  ColdFollowUp,
  ColdAssignment,
  ColdDistribution,
  ColdRevoke,
  ColdSettings,
} from "./cold-calls.dto.js";
import {
  TEAM_MEMBER_ROLES,
  isTeamLeadRole,
} from "../../../common/auth/company-roles.js";
import {
  releaseExpiredColdCalls,
  giveBackColdCalls,
} from "./cold-call-expiry.js";
// Unassigned, or handed back to a manager to hand out again.
/** Never called by its current holder: no outcome, and no call logged since
 * its history was last cleared (a "Not interested" give-back starts it over). */
const NOT_CALLED =
  "cc.outcome IS NULL AND (cc.last_called_at IS NULL OR cc.last_called_at<=cc.history_from)";
const DISTRIBUTABLE =
  "(cc.owner_user_id IS NULL OR cc.returned_at IS NOT NULL) AND cc.lead_id IS NULL AND coalesce(cc.outcome,'') NOT IN ('not_interested','closed_outside','wrong_number')";
/** The list's order: overdue callbacks (oldest first), then never-called
 * contacts, then the rest by callback date; newest added first within each. */
const LIST_ORDER = `CASE WHEN cc.lead_id IS NULL AND cc.follow_up_at<=now() THEN 0 WHEN ${NOT_CALLED} AND cc.lead_id IS NULL AND cc.pipeline_status IS NULL THEN 1 ELSE 2 END,(cc.follow_up_at IS NOT NULL AND cc.lead_id IS NULL) DESC,cc.follow_up_at ASC NULLS LAST,cc.created_at DESC,cc.id`;
/** A callback filter: due (now or earlier), today, upcoming or scheduled. */
const callbackWhere = (kind: string) =>
  [
    "cc.lead_id IS NULL AND cc.follow_up_at IS NOT NULL",
    {
      due: "cc.follow_up_at<=now()",
      today:
        "(cc.follow_up_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date",
      upcoming:
        "(cc.follow_up_at AT TIME ZONE 'Africa/Cairo')::date>(now() AT TIME ZONE 'Africa/Cairo')::date",
    }[kind],
  ]
    .filter(Boolean)
    .join(" AND ");
/** The shortest comment that counts when one is required. */
export const POTENTIAL_COMMENT_MIN = 5;
const brokerageWorkspace = (p: Principal) =>
  (p.company?.type ?? p.workspace?.company.type) === "brokerage";
@Injectable()
export class ColdCallsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}
  /** The company admin and Sales Admins upload, distribute and revoke. */
  private isManager(p: Principal) {
    return (
      p.permissions.includes("leads.manage") &&
      ((p.pool === "company_admin" && !p.workspace) ||
        (p.roles ?? [p.role]).includes("sales_admin"))
    );
  }
  /** The company's cold call rules (defaults when never set). */
  async settings(c: PoolClient, companyId: string) {
    const r = (
      await c.query(
        "SELECT potential_comment_required,pull_enabled,pull_batch_size,version FROM tenant.cold_call_settings WHERE company_id=$1",
        [companyId],
      )
    ).rows[0];
    return {
      potentialCommentRequired: !!r?.potential_comment_required,
      pullEnabled: !!r?.pull_enabled,
      pullBatchSize: (r?.pull_batch_size as number | undefined) ?? 40,
      version: r?.version ?? 0,
    };
  }
  /** The admin or a Sales Admin decides whether Potential needs a comment. */
  async saveSettings(p: Principal, b: ColdSettings) {
    if (!this.isManager(p))
      throw new ForbiddenException(
        "Only the company admin or a Sales Admin can change cold call settings",
      );
    return this.sales.write(
      p,
      "leads.manage",
      "cold_calls.settings",
      b,
      async (c) => {
        const now = await this.settings(c, p.companyId!);
        if (now.version !== b.version)
          throw new ConflictException("Settings changed; refresh first");
        const saved = (
          await c.query(
            `INSERT INTO tenant.cold_call_settings(company_id,potential_comment_required,pull_enabled,pull_batch_size,version,updated_by) VALUES($1,coalesce($2,false),coalesce($4,false),coalesce($5,40),1,$3)
             ON CONFLICT (company_id) DO UPDATE SET potential_comment_required=coalesce($2,tenant.cold_call_settings.potential_comment_required),pull_enabled=coalesce($4,tenant.cold_call_settings.pull_enabled),pull_batch_size=coalesce($5,tenant.cold_call_settings.pull_batch_size),version=tenant.cold_call_settings.version+1,updated_by=excluded.updated_by,updated_at=now()
             RETURNING potential_comment_required,pull_enabled,pull_batch_size,version`,
            [
              p.companyId,
              b.potentialCommentRequired ?? null,
              p.id,
              b.pullEnabled ?? null,
              b.pullBatchSize ?? null,
            ],
          )
        ).rows[0];
        const after = {
          potentialCommentRequired: saved.potential_comment_required,
          pullEnabled: saved.pull_enabled,
          pullBatchSize: saved.pull_batch_size,
        };
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "cold_calls.settings_changed",
          resourceType: "cold_call_settings",
          resourceId: p.companyId!,
          before: {
            potentialCommentRequired: now.potentialCommentRequired,
            pullEnabled: now.pullEnabled,
            pullBatchSize: now.pullBatchSize,
          },
          after,
          payload: after,
        });
        return { ...after, version: saved.version };
      },
    );
  }
  /** Cold calls waiting in a Team Leader's queue that a member can pull:
   * untouched ones (never called, no callback), oldest first. */
  private static readonly PULLABLE =
    "cc.company_id=$1 AND cc.owner_user_id=$2 AND cc.lead_id IS NULL AND cc.pipeline_status IS NULL AND cc.outcome IS NULL AND cc.follow_up_at IS NULL AND cc.returned_at IS NULL";
  /** Whether this person can pull a batch now, and why not. */
  private async pullState(c: PoolClient, p: Principal) {
    const settings = await this.settings(c, p.companyId!);
    const team = (
      await c.query(
        `SELECT t.lead_user_id AS "leaderId",l.name AS "leaderName" FROM tenant.users u JOIN tenant.teams t ON t.company_id=u.company_id AND t.id=u.team_id
         JOIN tenant.users l ON l.company_id=t.company_id AND l.id=t.lead_user_id AND l.status='active' AND l.deleted_at IS NULL
         WHERE u.company_id=$1 AND u.id=$2`,
        [p.companyId, p.id],
      )
    ).rows[0] as { leaderId: string; leaderName: string } | undefined;
    const leader = team && team.leaderId !== p.id ? team : null;
    const last = (
      await c.query(
        "SELECT cold_call_ids FROM tenant.cold_call_pulls WHERE company_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1",
        [p.companyId, p.id],
      )
    ).rows[0];
    // Still to call from the last batch: theirs, open, and no call logged yet.
    const pending = last
      ? (
          await c.query(
            "SELECT count(*)::int AS n FROM tenant.cold_calls WHERE company_id=$1 AND id=ANY($2::uuid[]) AND owner_user_id=$3 AND lead_id IS NULL AND pipeline_status IS NULL AND outcome IS NULL AND (last_called_at IS NULL OR last_called_at<=history_from)",
            [p.companyId, last.cold_call_ids, p.id],
          )
        ).rows[0].n
      : 0;
    const available = leader
      ? (
          await c.query(
            `SELECT count(*)::int AS n FROM tenant.cold_calls cc WHERE ${ColdCallsService.PULLABLE}`,
            [p.companyId, leader.leaderId],
          )
        ).rows[0].n
      : 0;
    const reason = !settings.pullEnabled
      ? "off"
      : !team
        ? "no_team"
        : !leader
          ? "leader"
          : pending > 0
            ? "finish_batch"
            : available === 0
              ? "empty"
              : null;
    return {
      enabled: settings.pullEnabled,
      batchSize: settings.pullBatchSize,
      leader: leader ? { id: leader.leaderId, name: leader.leaderName } : null,
      available,
      lastBatch: last ? (last.cold_call_ids as string[]).length : 0,
      pending,
      canPull: reason === null,
      reason,
    };
  }
  async pullStatus(p: Principal) {
    await this.sales.access(p, "leads.read");
    return this.db.tenant(p.companyId!, (c) => this.pullState(c, p));
  }
  /** Takes the next batch from the Team Leader's queue for this member. */
  async pull(p: Principal, b: { requestId: string }) {
    return this.sales.write(
      p,
      "leads.manage",
      "cold_calls.pull",
      b,
      async (c) => {
        // One pull at a time per person; the rows are skipped if locked by
        // a teammate pulling at the same moment.
        await c.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,80425115))",
          ["cold-pull:" + p.id],
        );
        await releaseExpiredColdCalls(c, p.companyId!);
        const state = await this.pullState(c, p);
        if (!state.canPull)
          throw new ConflictException({
            code: "pull_" + state.reason,
            message:
              state.reason === "finish_batch"
                ? `Call the rest of your last batch first: ${state.pending} of ${state.lastBatch} not called yet`
                : state.reason === "empty"
                  ? "Nothing is waiting with your Team Leader"
                  : state.reason === "off"
                    ? "Pulling cold calls is off for this company"
                    : "Pulling is for members of a team with a Team Leader",
          });
        const leader = state.leader!;
        const moved = (
          await c.query(
            `WITH picked AS (
               SELECT cc.id FROM tenant.cold_calls cc WHERE ${ColdCallsService.PULLABLE} ORDER BY cc.created_at,cc.id LIMIT $3 FOR UPDATE SKIP LOCKED
             ), moved AS (
               UPDATE tenant.cold_calls cc SET owner_user_id=$4,version=cc.version+1,updated_at=now() FROM picked WHERE cc.company_id=$1 AND cc.id=picked.id RETURNING cc.id
             ), logged AS (
               INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,details)
               SELECT $1,m.id,$4,'assigned',jsonb_build_object('pulled',true,'previousOwnerId',$2::uuid,'previousOwnerName',$5::text,'ownerId',$4::uuid,'ownerName',(SELECT name FROM tenant.users WHERE company_id=$1 AND id=$4))
               FROM moved m RETURNING cold_call_id
             )
             SELECT coalesce(array_agg(cold_call_id),'{}') AS ids FROM logged`,
            [p.companyId, leader.id, state.batchSize, p.id, leader.name],
          )
        ).rows[0].ids as string[];
        if (!moved.length)
          throw new ConflictException({
            code: "pull_empty",
            message: "Nothing is waiting with your Team Leader",
          });
        await c.query(
          "INSERT INTO tenant.cold_call_pulls(company_id,user_id,leader_user_id,cold_call_ids) VALUES($1,$2,$3,$4)",
          [p.companyId, p.id, leader.id, moved],
        );
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "cold_calls.pulled",
          resourceType: "cold_call_pull",
          resourceId: b.requestId,
          after: { leaderId: leader.id, pulled: moved.length },
          payload: { pulled: moved.length },
        });
        return { pulled: moved.length, leader: leader.name };
      },
    );
  }
  async uploadAccess(p: Principal) {
    await this.sales.access(p, "leads.manage");
    if (!this.isManager(p))
      throw new ForbiddenException(
        "Only the company admin or a Sales Admin can upload cold calls",
      );
  }
  isTeamLead(p: Principal) {
    return (
      p.pool === "company_user" &&
      (p.roles ?? [p.role]).some(isTeamLeadRole) &&
      p.permissions.includes("team.self.read")
    );
  }
  async managedTeam(c: PoolClient, p: Principal) {
    if (!this.isTeamLead(p)) return null;
    return (
      (
        await c.query(
          `SELECT t.id,t.name FROM tenant.teams t JOIN tenant.users u ON u.company_id=t.company_id AND u.id=t.lead_user_id JOIN platform.team_employee_status a ON a.company_id=u.company_id AND a.user_id=u.id WHERE t.company_id=$1 AND t.lead_user_id=$2 AND u.team_id=t.id AND u.status='active' AND u.deleted_at IS NULL AND a.status='active' FOR SHARE OF t,u`,
          [p.companyId, p.id],
        )
      ).rows[0] ?? null
    );
  }
  async scope(c: PoolClient, p: Principal, view?: string) {
    const team = await this.managedTeam(c, p);
    // Only managers see contacts that are waiting to be assigned.
    if (this.isManager(p) && view !== "mine")
      return { sql: "TRUE", args: [p.companyId] as any[], team };
    if (p.scope === "company" && view !== "mine")
      return {
        sql: "cc.owner_user_id IS NOT NULL",
        args: [p.companyId] as any[],
        team,
      };
    if (p.scope === "team" && view !== "mine")
      return {
        sql: "cc.owner_user_id=ANY($2::uuid[])",
        args: [p.companyId, visibleUsers(p)] as any[],
        team,
      };
    if (team && view !== "mine")
      return {
        sql: "(cc.owner_user_id=$2 OR EXISTS(SELECT 1 FROM tenant.users member WHERE member.company_id=cc.company_id AND member.id=cc.owner_user_id AND member.team_id=$3 AND member.deleted_at IS NULL))",
        args: [p.companyId, p.id, team.id],
        team,
      };
    return { sql: "cc.owner_user_id=$2", args: [p.companyId, p.id], team };
  }
  async row(c: PoolClient, p: Principal, id: string, lock = false) {
    await releaseExpiredColdCalls(c, p.companyId!);
    const s = await this.scope(c, p);
    const r = (
      await c.query(
        `SELECT cc.* FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND ${s.sql} AND cc.id=$${s.args.length + 1}${lock ? " FOR UPDATE OF cc" : ""}`,
        [...s.args, id],
      )
    ).rows[0];
    if (!r) throw new NotFoundException("Cold call not found");
    return r;
  }
  async allowedOwners(c: PoolClient, p: Principal) {
    const team = await this.managedTeam(c, p);
    const args: any[] = [p.companyId];
    let where = "";
    if (p.scope === "team") {
      args.push(visibleUsers(p));
      where = " AND u.id=ANY($2::uuid[])";
    } else if (p.scope !== "company") {
      args.push(p.id);
      where = " AND u.id=$2";
      if (team) {
        args.push(team.id);
        args.push(
          TEAM_MEMBER_ROLES.filter((r) => !isTeamLeadRole(r)) as string[],
        );
        where = ` AND (u.id=$2 OR (u.team_id=$3 AND EXISTS(SELECT 1 FROM tenant.roles r WHERE r.company_id=u.company_id AND r.key=ANY($4::text[]) AND (r.id=u.role_id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles ar WHERE ar.company_id=u.company_id AND ar.user_id=u.id AND ar.role_id=r.id)))))`;
      }
    }
    return (
      await c.query(
        `SELECT u.id,u.name FROM tenant.users u LEFT JOIN platform.team_employee_status a ON a.company_id=u.company_id AND a.user_id=u.id WHERE u.company_id=$1 AND u.status='active' AND u.deleted_at IS NULL AND (u.identity_pool='company_admin' OR a.status='active') AND EXISTS(SELECT 1 FROM tenant.roles r WHERE r.company_id=u.company_id AND 'leads.read'=ANY(r.permissions) AND (r.id=u.role_id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles ar WHERE ar.company_id=u.company_id AND ar.user_id=u.id AND ar.role_id=r.id))) ${where} ORDER BY u.name,u.id LIMIT 1000`,
        args,
      )
    ).rows;
  }
  async owner(c: PoolClient, p: Principal, id: string) {
    await c.query(
      "SELECT id FROM tenant.users WHERE company_id=$1 AND id=$2 FOR SHARE",
      [p.companyId, id],
    );
    const owners = await this.allowedOwners(c, p);
    if (!owners.some((x) => x.id === id))
      throw new ForbiddenException(
        "Choose an active salesperson in your permitted team",
      );
    return id;
  }
  async options(p: Principal) {
    await this.sales.access(p, "leads.read");
    return this.db.tenant(p.companyId!, async (c) => {
      const team = await this.managedTeam(c, p);
      const scope = await this.scope(c, p);
      return {
        // Sources of the contacts this user can see, for the list filter.
        sources: (
          await c.query(
            `SELECT DISTINCT cc.source FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND ${scope.sql} AND cc.source<>'' ORDER BY cc.source LIMIT 500`,
            scope.args,
          )
        ).rows.map((r) => r.source as string),
        // The same sources with how many contacts each holds, largest first.
        sourceCounts: (
          await c.query(
            `SELECT cc.source,count(*)::int AS n FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND ${scope.sql} AND cc.source<>'' GROUP BY cc.source ORDER BY n DESC,cc.source LIMIT 500`,
            scope.args,
          )
        ).rows,
        owners: p.permissions.includes("leads.manage")
          ? await this.allowedOwners(c, p)
          : [],
        canImport: this.isManager(p),
        canDistribute: this.isManager(p),
        // Potential needs a comment; managers can change it.
        settings: await this.settings(c, p.companyId!),
        canConfigure: this.isManager(p),
        teams: this.isManager(p)
          ? (
              await c.query(
                "SELECT t.id,t.name,u.name AS \"leadName\" FROM tenant.teams t JOIN tenant.users u ON u.company_id=t.company_id AND u.id=t.lead_user_id WHERE t.company_id=$1 AND u.status='active' AND u.deleted_at IS NULL ORDER BY t.name,t.id",
                [p.companyId],
              )
            ).rows
          : [],
        // Teams for the list filter; a team leader sees their own team.
        filterTeams:
          p.scope === "company"
            ? await filterTeams(c, p)
            : p.scope === "team" || team
              ? await filterTeams(c, p, team ? [p.id] : [])
              : [],
        // Open, unassigned contacts per source: what a distribution would hand out.
        distributable: this.isManager(p)
          ? (
              await c.query(
                `SELECT source,count(*)::int AS available FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.source<>'' AND ${DISTRIBUTABLE} GROUP BY source ORDER BY source LIMIT 500`,
                [p.companyId],
              )
            ).rows
          : [],
        canAssign:
          p.permissions.includes("leads.manage") &&
          (p.scope === "company" || p.scope === "team" || !!team),
        scope:
          p.scope === "company"
            ? "company"
            : p.scope === "team" || team
              ? "team"
              : "own",
        team: team?.name ?? null,
        timeZone: "Africa/Cairo",
      };
    });
  }
  async activity(
    c: PoolClient,
    p: Principal,
    id: string,
    kind: string,
    notes = "",
    outcome: string | null = null,
    followUpAt: Date | null = null,
    details: any = {},
  ) {
    await c.query(
      "INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,notes,outcome,follow_up_at,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [p.companyId, id, p.id, kind, notes, outcome, followUpAt, details],
    );
    await recordTenantEvent(c, {
      companyId: p.companyId!,
      actorId: p.id,
      action: "cold_call." + kind,
      resourceType: "cold_call",
      resourceId: id,
      after: { outcome, followUpAt, ...details },
      payload: { coldCallId: id, kind },
    });
  }
  /** Activity before a contact was handed back clean is for managers only. */
  private historyWhere(p: Principal, a = "a") {
    return this.isManager(p)
      ? "TRUE"
      : `NOT EXISTS(SELECT 1 FROM tenant.cold_calls hf WHERE hf.company_id=${a}.company_id AND hf.id=${a}.cold_call_id AND ${a}.created_at<=hf.history_from)`;
  }
  async detail(p: Principal, id: string, page = 1) {
    await this.sales.access(p, "leads.read");
    return this.db.tenant(p.companyId!, async (c) => {
      const r = await this.row(c, p, id);
      const shown = this.historyWhere(p);
      const history = (
        await c.query(
          `SELECT a.id,a.kind,a.outcome,a.notes,a.follow_up_at AS "followUpAt",a.details,a.created_at AS "createdAt",u.name AS actor,(cc.history_from IS NOT NULL AND a.created_at<=cc.history_from) AS previous FROM tenant.cold_call_activities a JOIN tenant.cold_calls cc ON cc.company_id=a.company_id AND cc.id=a.cold_call_id LEFT JOIN tenant.users u ON u.company_id=a.company_id AND u.id=a.actor_id WHERE a.company_id=$1 AND a.cold_call_id=$2 AND ${shown} ORDER BY a.created_at DESC,a.id DESC LIMIT 25 OFFSET $3`,
          [p.companyId, id, (page - 1) * 25],
        )
      ).rows;
      const total = (
        await c.query(
          `SELECT count(*)::int n FROM tenant.cold_call_activities a WHERE a.company_id=$1 AND a.cold_call_id=$2 AND ${shown}`,
          [p.companyId, id],
        )
      ).rows[0].n;
      return {
        item: {
          id: r.id,
          name: r.name,
          phone: r.phone,
          source: r.source,
          project: r.project,
          ownerId: r.owner_user_id,
          assignmentExpiresAt: r.assignment_expires_at,
          leadId: r.lead_id,
          pipelineStatus: r.pipeline_status,
          version: r.version,
          outcome: r.outcome,
          followUpAt: r.follow_up_at,
          lastCalledAt: r.last_called_at,
          returnedAt: r.returned_at,
        },
        history,
        total,
        page,
      };
    });
  }
  check(r: any, version: number, allowConverted = false) {
    if (r.version !== version)
      throw new ConflictException("Record changed; refresh first");
    if ((r.lead_id || r.pipeline_status) && !allowConverted)
      throw new ConflictException(
        r.lead_id
          ? "This contact was converted. Continue its sales activity in Leads."
          : "This contact is on the Pipeline. Continue its sales activity there.",
      );
  }
  async followDate(c: PoolClient, value?: string | null) {
    if (!value) return null;
    const date = value.slice(0, 10);
    if (
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date ||
      Number(value.slice(11, 13)) > 23 ||
      Number(value.slice(14, 16)) > 59
    )
      throw new BadRequestException("Invalid Cairo callback date");
    const r = (
      await c.query(
        `SELECT ($1::text::timestamp AT TIME ZONE 'Africa/Cairo') AS due,to_char(($1::text::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo','YYYY-MM-DD"T"HH24:MI')=$1::text AS exact,($1::text::timestamp AT TIME ZONE 'Africa/Cairo')>now() AS future,($1::text::timestamp AT TIME ZONE 'Africa/Cairo')<=now()+interval '2 years' AS bounded`,
        [value],
      )
    ).rows[0];
    if (!r.exact || !r.future || !r.bounded)
      throw new BadRequestException(
        "Choose a future callback within two years, in Cairo time",
      );
    return r.due;
  }
  async logCall(p: Principal, id: string, b: ColdCallLog) {
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.call:" + id,
      b,
      async (c) => {
        const r = await this.row(c, p, id, true);
        this.check(r, b.version);
        const terminal = [
          "not_interested",
          "closed_outside",
          "wrong_number",
        ].includes(b.outcome);
        if (terminal && b.followUpAt)
          throw new BadRequestException(
            "Closed call outcomes cannot have a callback",
          );
        if (b.outcome === "answered" && !b.notes?.trim())
          throw new BadRequestException({
            code: "call_feedback_required",
            message: "Write what the contact said on the call",
            field: "notes",
          });
        if (b.outcome === "callback" && !b.followUpAt)
          throw new BadRequestException("A callback date is required");
        const due = await this.followDate(c, b.followUpAt);
        await c.query(
          "UPDATE tenant.cold_calls SET outcome=$3,last_called_at=now(),follow_up_at=$4,updated_at=now(),version=version+1 WHERE company_id=$1 AND id=$2",
          [p.companyId, id, b.outcome, due],
        );
        await this.activity(
          c,
          p,
          id,
          "call",
          b.notes?.trim() ?? "",
          b.outcome,
          due,
        );
        // Not interested: back to the manager who handed it out, to go to
        // someone else with a clean slate.
        if (b.outcome === "not_interested") {
          await giveBackColdCalls(c, p.companyId!, {
            where: "cc.id=$5",
            args: [id],
            reason: "not_interested",
            actorId: p.id,
            clean: true,
          });
          return { id, version: r.version + 2, returned: true };
        }
        return { id, version: r.version + 1 };
      },
    );
  }
  async note(p: Principal, id: string, b: ColdNote) {
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.note:" + id,
      b,
      async (c) => {
        const r = await this.row(c, p, id, true);
        this.check(r, b.version, true);
        if (!b.notes.trim()) throw new BadRequestException("Enter a note");
        await c.query(
          "UPDATE tenant.cold_calls SET version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
          [p.companyId, id],
        );
        await this.activity(c, p, id, "note", b.notes.trim());
        return { id, version: r.version + 1 };
      },
    );
  }
  async followUp(p: Principal, id: string, b: ColdFollowUp) {
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.follow_up:" + id,
      b,
      async (c) => {
        const r = await this.row(c, p, id, true);
        this.check(r, b.version);
        if (
          ["not_interested", "closed_outside", "wrong_number"].includes(
            r.outcome,
          ) &&
          b.followUpAt
        )
          throw new BadRequestException(
            "Record a new open call outcome before scheduling a closed contact",
          );
        if (!Object.prototype.hasOwnProperty.call(b, "followUpAt"))
          throw new BadRequestException(
            "Provide a callback date or null to cancel it",
          );
        const due = await this.followDate(c, b.followUpAt);
        await c.query(
          "UPDATE tenant.cold_calls SET follow_up_at=$3,updated_at=now(),version=version+1 WHERE company_id=$1 AND id=$2",
          [p.companyId, id, due],
        );
        await this.activity(
          c,
          p,
          id,
          "follow_up",
          b.notes?.trim() ?? "",
          null,
          due,
          { previousFollowUpAt: r.follow_up_at },
        );
        return { id, version: r.version + 1 };
      },
    );
  }
  async assign(p: Principal, b: ColdAssignment) {
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.assign",
      b,
      async (c) => {
        if (
          p.scope !== "company" &&
          p.scope !== "team" &&
          !(await this.managedTeam(c, p))
        )
          throw new ForbiddenException(
            "Only company management or the current team lead can assign cold calls",
          );
        if (new Set(b.items.map((x) => x.id)).size !== b.items.length)
          throw new BadRequestException("Duplicate assignment records");
        await this.owner(c, p, b.ownerId);
        for (const item of [...b.items].sort((a, b) =>
          a.id.localeCompare(b.id),
        )) {
          const r = await this.row(c, p, item.id, true);
          this.check(r, item.version);
          // A manager's assignment has no end date. A team leader passing a
          // distributed contact on keeps the period it came with.
          const permanent = this.isManager(p);
          if (
            r.owner_user_id === b.ownerId &&
            !(permanent && r.assignment_expires_at) &&
            !r.returned_at
          )
            continue;
          await c.query(
            "UPDATE tenant.cold_calls SET owner_user_id=$3,assignment_expires_at=CASE WHEN $4::boolean THEN NULL ELSE assignment_expires_at END,distributed_by=CASE WHEN $4::boolean THEN $5::uuid ELSE distributed_by END,returned_at=NULL,version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
            [p.companyId, item.id, b.ownerId, permanent, p.id],
          );
          const names = (
            await c.query(
              "SELECT id,name FROM tenant.users WHERE company_id=$1 AND id=ANY($2::uuid[])",
              [p.companyId, [r.owner_user_id, b.ownerId]],
            )
          ).rows;
          await this.activity(
            c,
            p,
            item.id,
            "assigned",
            "",
            null,
            r.follow_up_at,
            {
              previousOwnerId: r.owner_user_id,
              ownerId: b.ownerId,
              previousOwnerName: names.find((x) => x.id === r.owner_user_id)
                ?.name,
              ownerName: names.find((x) => x.id === b.ownerId)?.name,
            },
          );
        }
        return { assigned: b.items.length };
      },
    );
  }
  /** Hands the open, unassigned contacts of a source (all of them, or the
   * oldest `count`) to one salesperson, or to a team for a number of days: all
   * to its leader, or split evenly at random among its members (with or
   * without the leader). */
  async distribute(p: Principal, b: ColdDistribution) {
    if (!this.isManager(p))
      throw new ForbiddenException(
        "Only the company admin or a Sales Admin can distribute cold calls",
      );
    if (!!b.ownerId === !!b.teamId)
      throw new BadRequestException("Choose a salesperson or a team");
    if (b.split && !b.teamId)
      throw new BadRequestException("Splitting applies to a team only");
    const days = b.days ?? 1;
    const split = b.split ?? "leader";
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.distribute",
      b,
      async (c) => {
        await releaseExpiredColdCalls(c, p.companyId!);
        let owners: string[] = [b.ownerId!],
          teamName: string | null = null;
        if (b.teamId) {
          const team = (
            await c.query(
              "SELECT name,lead_user_id FROM tenant.teams WHERE company_id=$1 AND id=$2",
              [p.companyId, b.teamId],
            )
          ).rows[0];
          if (!team) throw new BadRequestException("Choose a team");
          teamName = team.name;
          if (split === "leader") {
            if (!team.lead_user_id)
              throw new BadRequestException("Choose a team with a team leader");
            owners = [team.lead_user_id];
          } else {
            const members = (
              await c.query(
                "SELECT id FROM tenant.users WHERE company_id=$1 AND team_id=$2 AND deleted_at IS NULL",
                [p.companyId, b.teamId],
              )
            ).rows.map((r) => r.id as string);
            const allowed = new Set(
              (await this.allowedOwners(c, p)).map((x) => x.id as string),
            );
            const pool = new Set(members);
            if (split === "members") pool.delete(team.lead_user_id);
            else if (team.lead_user_id) pool.add(team.lead_user_id);
            owners = [...pool].filter((id) => allowed.has(id));
            if (!owners.length)
              throw new BadRequestException(
                split === "members"
                  ? "This team has no active members besides its leader"
                  : "This team has no active members",
              );
          }
        }
        for (const id of owners) await this.owner(c, p, id);
        if (b.count) {
          const available = (
            await c.query(
              `SELECT count(*)::int AS n FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.source=$2 AND ${DISTRIBUTABLE}`,
              [p.companyId, b.source],
            )
          ).rows[0].n;
          if (available && b.count > available)
            throw new BadRequestException(
              `Only ${available} unassigned contacts are available in this source`,
            );
        }
        // Contacts are shuffled and dealt in turn, so each person gets an
        // even share; who gets the leftover ones is random too.
        const result = (
          await c.query(
            `WITH locked AS (
               SELECT cc.id FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.source=$2 AND ${DISTRIBUTABLE} ORDER BY cc.created_at,cc.id LIMIT $7 FOR UPDATE
             ), dealt AS (
               SELECT l.id,o.owner_id FROM (SELECT id,row_number() OVER (ORDER BY random()) AS n FROM locked) l
               JOIN (SELECT owner_id,row_number() OVER (ORDER BY random()) AS n FROM unnest($3::uuid[]) AS owner_id) o
                 ON o.n = ((l.n-1) % cardinality($3::uuid[])) + 1
             ), given AS (
               UPDATE tenant.cold_calls cc SET owner_user_id=d.owner_id,assignment_expires_at=now()+make_interval(days=>$4),distributed_by=$5,returned_at=NULL,version=cc.version+1,updated_at=now()
               FROM dealt d WHERE cc.company_id=$1 AND cc.id=d.id RETURNING cc.id,cc.owner_user_id,cc.assignment_expires_at
             ), logged AS (
               INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,details)
               SELECT $1,g.id,$5,'assigned',jsonb_build_object('distribution',true,'ownerId',g.owner_user_id,'ownerName',(SELECT name FROM tenant.users WHERE company_id=$1 AND id=g.owner_user_id),'teamName',$6::text,'days',$4::int,'expiresAt',g.assignment_expires_at)
               FROM given g RETURNING 1
             )
             SELECT (SELECT count(*)::int FROM logged) AS assigned,(SELECT max(assignment_expires_at) FROM given) AS "expiresAt",
               (SELECT coalesce(jsonb_agg(jsonb_build_object('ownerId',x.owner_user_id,'ownerName',u.name,'assigned',x.n) ORDER BY u.name),'[]'::jsonb)
                  FROM (SELECT owner_user_id,count(*)::int AS n FROM given GROUP BY owner_user_id) x
                  JOIN tenant.users u ON u.company_id=$1 AND u.id=x.owner_user_id) AS "perOwner"`,
            [
              p.companyId,
              b.source,
              owners,
              days,
              p.id,
              teamName,
              b.count ?? null,
            ],
          )
        ).rows[0];
        const ownerId = owners.length === 1 ? owners[0] : null;
        if (!result.assigned)
          throw new ConflictException(
            "This source has no unassigned contacts left to distribute",
          );
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "cold_calls.distributed",
          resourceType: "cold_call_distribution",
          resourceId: b.requestId,
          after: {
            source: b.source,
            ownerId,
            teamId: b.teamId ?? null,
            split: b.teamId ? split : null,
            days,
            count: b.count ?? null,
            assigned: result.assigned,
            perOwner: result.perOwner,
          },
          payload: { assigned: result.assigned },
        });
        return {
          assigned: result.assigned,
          expiresAt: result.expiresAt,
          perOwner: result.perOwner,
        };
      },
    );
  }
  async revoke(p: Principal, b: ColdRevoke) {
    if (!this.isManager(p))
      throw new ForbiddenException(
        "Only the company admin or a Sales Admin can revoke cold calls",
      );
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.revoke",
      b,
      async (c) => {
        if (new Set(b.items.map((x) => x.id)).size !== b.items.length)
          throw new BadRequestException("Duplicate records");
        let revoked = 0;
        for (const item of [...b.items].sort((a, b) =>
          a.id.localeCompare(b.id),
        )) {
          const r = await this.row(c, p, item.id, true);
          this.check(r, item.version);
          if (!r.owner_user_id) continue;
          await c.query(
            "UPDATE tenant.cold_calls SET owner_user_id=NULL,assignment_expires_at=NULL,returned_at=NULL,version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
            [p.companyId, item.id],
          );
          const previous = (
            await c.query(
              "SELECT name FROM tenant.users WHERE company_id=$1 AND id=$2",
              [p.companyId, r.owner_user_id],
            )
          ).rows[0];
          await this.activity(c, p, item.id, "unassigned", "", null, null, {
            reason: "revoked",
            previousOwnerId: r.owner_user_id,
            previousOwnerName: previous?.name,
          });
          revoked++;
        }
        return { revoked };
      },
    );
  }
  async list(p: Principal, q: ColdQuery) {
    await this.sales.access(p, "leads.read");
    return this.db.tenant(p.companyId!, async (c) => {
      await releaseExpiredColdCalls(c, p.companyId!);
      const scope = await this.scope(c, p, q.view),
        args: any[] = [...scope.args],
        base = ["cc.company_id=$1", scope.sql];
      if (q.ownerId) {
        args.push(q.ownerId);
        base.push("cc.owner_user_id=$" + args.length);
      }
      if (q.teamId)
        base.push(teamOwnerWhere(args, q.teamId, "cc.owner_user_id"));
      if (q.ownerIds?.length)
        base.push(reachOwnerWhere(args, q.ownerIds, "cc.owner_user_id", p.id));
      if (q.teamIds?.length)
        base.push(
          "(" +
            q.teamIds
              .map((t) => teamOwnerWhere(args, t, "cc.owner_user_id"))
              .join(" OR ") +
            ")",
        );
      if (q.assignment === "assigned")
        base.push("cc.owner_user_id IS NOT NULL AND cc.returned_at IS NULL");
      if (q.assignment === "unassigned") base.push("cc.owner_user_id IS NULL");
      if (q.assignment === "returned") base.push("cc.returned_at IS NOT NULL");
      const baseSql = base.join(" AND ");
      const summary = (
        await c.query(
          `SELECT count(*) FILTER(WHERE cc.lead_id IS NULL AND coalesce(cc.outcome,'') NOT IN ('not_interested','closed_outside','wrong_number'))::int AS open,count(*) FILTER(WHERE cc.lead_id IS NULL AND cc.follow_up_at<=now())::int AS due,count(*) FILTER(WHERE cc.lead_id IS NULL AND (cc.follow_up_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date)::int AS today,count(*) FILTER(WHERE cc.lead_id IS NULL AND (cc.follow_up_at AT TIME ZONE 'Africa/Cairo')::date>(now() AT TIME ZONE 'Africa/Cairo')::date)::int AS upcoming,count(*) FILTER(WHERE cc.returned_at IS NOT NULL)::int AS returned,count(*) FILTER(WHERE ${NOT_CALLED} AND cc.lead_id IS NULL AND cc.pipeline_status IS NULL)::int AS "notCalled" FROM tenant.cold_calls cc WHERE ${baseSql}`,
          args,
        )
      ).rows[0];
      const where = [...base];
      const sources = [
        ...new Set([...(q.sources ?? []), ...(q.source ? [q.source] : [])]),
      ];
      if (sources.length) {
        args.push(sources);
        where.push("cc.source=ANY($" + args.length + "::text[])");
      }
      if (q.q) {
        args.push("%" + q.q + "%");
        where.push(
          "(cc.name ILIKE $" +
            args.length +
            " OR cc.phone ILIKE $" +
            args.length +
            " OR cc.project ILIKE $" +
            args.length +
            ")",
        );
      }
      if (q.status !== "all")
        where.push(
          q.status === "converted"
            ? "cc.lead_id IS NOT NULL"
            : q.status === "pipeline"
              ? "cc.pipeline_status IS NOT NULL"
              : q.status === "closed"
                ? "cc.lead_id IS NULL AND cc.outcome IN ('not_interested','closed_outside','wrong_number')"
                : q.status === "open"
                  ? "cc.lead_id IS NULL AND coalesce(cc.outcome,'') NOT IN ('not_interested','closed_outside','wrong_number')"
                  : q.status === "active"
                    ? "cc.lead_id IS NULL AND cc.pipeline_status IS NULL AND coalesce(cc.outcome,'') NOT IN ('not_interested','closed_outside','wrong_number')"
                    : "cc.lead_id IS NULL",
        );
      const outcomes = [
        ...new Set([...(q.outcomes ?? []), ...(q.outcome ? [q.outcome] : [])]),
      ];
      let outcomeSql = "";
      if (outcomes.length) {
        const real = outcomes.filter((o) => o !== "none");
        const any: string[] = [];
        if (outcomes.includes("none")) any.push(NOT_CALLED);
        if (real.length) {
          args.push(real);
          any.push("cc.outcome=ANY($" + args.length + "::text[])");
        }
        outcomeSql = "(" + any.join(" OR ") + ")";
      }
      for (const [from, to, column] of [
        [q.addedFrom, q.addedTo, "cc.created_at"],
        [q.calledFrom, q.calledTo, "cc.last_called_at"],
      ] as const) {
        if (from && to && from > to)
          throw new BadRequestException("The start date is after the end date");
        for (const [day, op] of [
          [from, ">="],
          [to, "<="],
        ] as const)
          if (day) {
            const d = new Date(day + "T00:00:00Z");
            if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day)
              throw new BadRequestException("Choose a valid date");
            args.push(day);
            where.push(
              `(${column} AT TIME ZONE 'Africa/Cairo')::date${op}$${args.length}::date`,
            );
          }
      }
      const callbackSql =
        q.callback && q.callback !== "all" ? callbackWhere(q.callback) : "";
      const and = (...parts: string[]) => parts.filter(Boolean).join(" AND ");
      // Quick-filter counts: the other filters and the search stay on, and
      // each shortcut replaces its own filter (outcome or callback).
      const shortcuts = (
        await c.query(
          `SELECT count(*) FILTER(WHERE ${and(callbackSql, NOT_CALLED)})::int AS "notCalled",count(*) FILTER(WHERE ${and(outcomeSql, callbackWhere("due"))})::int AS due,count(*) FILTER(WHERE ${and(outcomeSql, callbackWhere("today"))})::int AS today,count(*) FILTER(WHERE ${and(callbackSql, "cc.outcome='interested'")})::int AS interested FROM tenant.cold_calls cc WHERE ${where.join(" AND ")}`,
          args,
        )
      ).rows[0];
      if (outcomeSql) where.push(outcomeSql);
      if (callbackSql) where.push(callbackSql);
      const sql = where.join(" AND "),
        total = (
          await c.query(
            "SELECT count(*)::int n FROM tenant.cold_calls cc WHERE " + sql,
            args,
          )
        ).rows[0].n;
      const items = (
        await c.query(
          `SELECT cc.id,cc.name,cc.phone,cc.source,cc.project,cc.owner_user_id AS "ownerId",u.name AS owner,cc.assignment_expires_at AS "assignmentExpiresAt",cc.lead_id AS "leadId",cc.pipeline_status AS "pipelineStatus",cc.version,cc.created_at AS "createdAt",cc.outcome,cc.last_called_at AS "lastCalledAt",cc.follow_up_at AS "followUpAt",cc.returned_at AS "returnedAt",(cc.follow_up_at<=now() AND cc.lead_id IS NULL) AS "callbackDue",l.owner_user_id AS "leadOwnerId",lc.notes AS "lastComment",lc.created_at AS "lastCommentAt",lc.actor AS "lastCommentBy" FROM tenant.cold_calls cc LEFT JOIN tenant.users u ON u.company_id=cc.company_id AND u.id=cc.owner_user_id LEFT JOIN tenant.leads l ON l.company_id=cc.company_id AND l.id=cc.lead_id
           LEFT JOIN LATERAL (SELECT a.notes,a.created_at,au.name AS actor FROM tenant.cold_call_activities a LEFT JOIN tenant.users au ON au.company_id=a.company_id AND au.id=a.actor_id WHERE a.company_id=cc.company_id AND a.cold_call_id=cc.id AND a.notes<>'' AND ${this.historyWhere(p)} ORDER BY a.created_at DESC,a.id DESC LIMIT 1) lc ON true
           WHERE ${sql} ORDER BY ${LIST_ORDER} LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
          [...args, q.limit, (q.page - 1) * q.limit],
        )
      ).rows.map((r) => ({
        ...r,
        canMarkPotential:
          !r.leadId &&
          !r.pipelineStatus &&
          !!r.ownerId &&
          !["wrong_number", "not_interested", "closed_outside"].includes(
            r.outcome,
          ) &&
          canSee(p, r.ownerId),
        canOpenLead: !!r.leadId && canSee(p, r.leadOwnerId),
      }));
      return {
        items,
        total,
        page: q.page,
        limit: q.limit,
        summary,
        shortcuts,
        timeZone: "Africa/Cairo",
      };
    });
  }
  async existing(c: PoolClient, p: Principal, phones: string[]) {
    return new Set(
      (
        await c.query(
          "SELECT phone FROM tenant.cold_calls WHERE company_id=$1 AND phone=ANY($2::text[]) UNION SELECT phone FROM tenant.leads WHERE company_id=$1 AND phone=ANY($2::text[])",
          [p.companyId, phones],
        )
      ).rows.map((r) => r.phone),
    );
  }
  async columns(p: Principal, file: ColdFile | undefined) {
    await this.uploadAccess(p);
    return inspectColdFile(file);
  }
  async preview(p: Principal, file: ColdFile | undefined, b: ColdPreview) {
    await this.uploadAccess(p);
    const data = await parseColdFile(file, coldMappings(b));
    return this.db.tenant(p.companyId!, async (c) => {
      if (!b.unassigned) await this.owner(c, p, b.ownerId ?? p.id);
      const existing = await this.existing(
          c,
          p,
          data.rows.map((x) => x.phone),
        ),
        valid = data.rows.filter((x) => !existing.has(x.phone));
      return {
        total: data.total,
        valid: valid.length,
        duplicates: data.duplicate + data.rows.length - valid.length,
        rejected: data.errors.length,
        empty: data.empty,
        errors: data.errors,
        sample: valid.slice(0, 10),
        fileHash: data.hash,
      };
    });
  }
  async import(
    p: Principal,
    file: ColdFile | undefined,
    b: ColdImport,
    progress?: (percent: number) => Promise<void>,
  ) {
    await this.uploadAccess(p);
    const data = await parseColdFile(file, coldMappings(b));
    await progress?.(35);
    return this.sales.write(
      p,
      "leads.manage",
      "cold_calls.import",
      { ...b, fileHash: data.hash } as any,
      async (c) => {
        const owner = b.unassigned
          ? null
          : await this.owner(c, p, b.ownerId ?? p.id);
        const existing = await this.existing(
            c,
            p,
            data.rows.map((x) => x.phone),
          ),
          valid = data.rows.filter((x) => !existing.has(x.phone));
        const count = (
          await c.query(
            "SELECT count(*)::int n FROM tenant.cold_calls WHERE company_id=$1",
            [p.companyId],
          )
        ).rows[0].n;
        if (count + valid.length > 100000)
          throw new BadRequestException(
            "Company cold-call storage limit reached (100,000 records)",
          );
        // Up to 6,000 rows: insert them 500 at a time.
        for (let i = 0; i < valid.length; i += 500) {
          const part = valid.slice(i, i + 500);
          await c.query(
            "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by,source,project,distributed_by) SELECT $1,x.name,x.phone,$2,$3,$4,x.project,CASE WHEN $2::uuid IS NULL THEN NULL ELSE $3::uuid END FROM unnest($5::text[],$6::text[],$7::text[]) AS x(name,phone,project)",
            [
              p.companyId,
              owner,
              p.id,
              b.source ?? "",
              part.map((r) => r.name),
              part.map((r) => r.phone),
              part.map((r) => r.project),
            ],
          );
        }
        const result = {
          imported: valid.length,
          total: data.total,
          duplicates: data.duplicate + data.rows.length - valid.length,
          rejected: data.errors.length,
          empty: data.empty,
          errors: data.errors,
        };
        await recordTenantEvent(c, {
          companyId: p.companyId!,
          actorId: p.id,
          action: "cold_calls.imported",
          resourceType: "cold_call_import",
          resourceId: b.requestId,
          after: {
            ...result,
            errors: undefined,
            fileHash: data.hash,
            source: b.source ?? "",
          },
          payload: { imported: valid.length },
        });
        return result;
      },
    );
  }
  /** Moves a cold call onto (or along) the Pipeline board as a brokerage
   * stage, starting with "potential" -- it never creates a tenant.leads
   * row. Dragging the resulting card between Pipeline columns calls this
   * same action again with the target status. */
  async pipelineStatus(p: Principal, id: string, b: ColdPipelineStatus) {
    if (!brokerageWorkspace(p)) throw new ForbiddenException();
    return this.sales.write(
      p,
      "leads.manage",
      "cold_calls.pipeline_status:" + id,
      b,
      async (c) => {
        const row = await this.row(c, p, id, true);
        if (!canSee(p, row.owner_user_id))
          throw new ForbiddenException(
            "Only the assigned salesperson can move this contact",
          );
        if (
          ["not_interested", "closed_outside", "wrong_number"].includes(
            row.outcome,
          )
        )
          throw new ConflictException(
            "Record a new open call outcome before moving this contact onto the pipeline",
          );
        if (!row.owner_user_id)
          throw new ConflictException("Assign this contact first");
        if (row.lead_id)
          throw new ConflictException(
            "This contact is already linked to a lead",
          );
        if (row.version !== b.version)
          throw new ConflictException("Record changed; refresh first");
        if (row.pipeline_status === b.status)
          throw new ConflictException("Already at that pipeline stage");
        const comment = b.comment?.trim() ?? "";
        if (
          b.status === "potential" &&
          comment.length < POTENTIAL_COMMENT_MIN &&
          (await this.settings(c, p.companyId!)).potentialCommentRequired
        )
          throw new BadRequestException({
            code: "potential_comment_required",
            message: "Write why this contact is potential",
            field: "comment",
          });
        await c.query(
          "UPDATE tenant.cold_calls SET pipeline_status=$3,follow_up_at=NULL,updated_at=now(),version=version+1 WHERE company_id=$1 AND id=$2",
          [p.companyId, id, b.status],
        );
        // The comment is saved with the change, so it shows as the latest comment.
        await this.activity(c, p, id, "pipeline_status", comment, null, null, {
          from: row.pipeline_status,
          to: b.status,
        });
        return { id, pipelineStatus: b.status };
      },
    );
  }
  /** Cold calls currently placed on the Pipeline board (never a full page's
   * worth in practice -- this is a deliberate, manual per-contact action). */
  /** Cold calls on the pipeline board, narrowed by the board's filters.
   * Filters only leads have (segment, campaign, budget, stage, unit type, a
   * deal, archived) leave cold calls out. */
  async boardItems(p: Principal, q: Partial<SalesQuery> = {}) {
    if (!brokerageWorkspace(p)) return [];
    if (
      q.segment ||
      q.campaignId ||
      q.budgetMinMinor ||
      q.budgetMaxMinor ||
      q.stage ||
      q.unitType ||
      q.hasDeal === "true" ||
      q.archived === "archived" ||
      q.unitTypes?.length
    )
      return [];
    await this.sales.access(p, "pipeline.read");
    return this.db.tenant(p.companyId!, async (c) => {
      const scope = await this.scope(c, p);
      const args = [...scope.args];
      const where = [scope.sql];
      const add = (sql: string, v: unknown) => {
        args.push(v);
        where.push(sql.replaceAll("?", "$" + args.length));
      };
      if (q.ownerId) add("cc.owner_user_id=?", q.ownerId);
      if (q.teamId) where.push(teamOwnerWhere(args, q.teamId, "cc.owner_user_id"));
      if (q.unassigned === "true") where.push("cc.owner_user_id IS NULL");
      if (q.leadStatus) add("cc.pipeline_status=?", q.leadStatus);
      if (q.source) add("cc.source=?", q.source);
      // Cold calls keep the project as typed in the file: match its name.
      if (q.projectId)
        add(
          "EXISTS(SELECT 1 FROM tenant.projects pr WHERE pr.company_id=cc.company_id AND pr.id=? AND lower(btrim(cc.project)) IN (lower(pr.name->>'en'),lower(pr.name->>'ar')))",
          q.projectId,
        );
      if (q.idleDays)
        add(
          "coalesce(cc.last_called_at,cc.updated_at,cc.created_at)<now()-make_interval(days=>?::int)",
          q.idleDays,
        );
      if (q.followUp) {
        const day = "(cc.follow_up_at AT TIME ZONE 'Africa/Cairo')::date",
          today = "(now() AT TIME ZONE 'Africa/Cairo')::date";
        where.push(
          {
            overdue: `${day}<${today}`,
            today: `${day}=${today}`,
            due: `${day}<=${today}`,
            week: `${day}>=${today} AND ${day}<${today}+7`,
            none: "cc.follow_up_at IS NULL",
          }[q.followUp as "overdue" | "today" | "due" | "week" | "none"],
        );
      }
      if (q.ownerIds?.length) where.push(reachOwnerWhere(args, q.ownerIds, "cc.owner_user_id", p.id));
      if (q.leadStatuses?.length) add("cc.pipeline_status=ANY(?::text[])", q.leadStatuses);
      if (q.sources?.length) add("cc.source=ANY(?::text[])", q.sources);
      if (q.projectIds?.length)
        add(
          "EXISTS(SELECT 1 FROM tenant.projects pr WHERE pr.company_id=cc.company_id AND pr.id=ANY(?::uuid[]) AND lower(btrim(cc.project)) IN (lower(pr.name->>'en'),lower(pr.name->>'ar')))",
          q.projectIds,
        );
      if (q.createdFrom)
        add("(cc.created_at AT TIME ZONE 'Africa/Cairo')::date>=?::date", q.createdFrom);
      if (q.createdTo)
        add("(cc.created_at AT TIME ZONE 'Africa/Cairo')::date<=?::date", q.createdTo);
      if (q.q)
        add(
          "(cc.name ILIKE ? OR cc.phone ILIKE ?)",
          "%" + q.q.replace(/[\\%_]/g, "\\$&") + "%",
        );
      return (
        await c.query(
          `SELECT cc.id,cc.name,cc.phone,cc.owner_user_id,u.name AS owner_name,cc.pipeline_status,cc.version,cc.updated_at,coalesce(cc.last_called_at,cc.updated_at,cc.created_at) AS last_activity_at,(cc.follow_up_at AT TIME ZONE 'Africa/Cairo')::date::text AS follow_up_on,(SELECT a.notes FROM tenant.cold_call_activities a WHERE a.company_id=cc.company_id AND a.cold_call_id=cc.id AND coalesce(btrim(a.notes),'')<>'' AND ${this.historyWhere(p)} ORDER BY a.created_at DESC,a.id DESC LIMIT 1) AS last_comment FROM tenant.cold_calls cc LEFT JOIN tenant.users u ON u.company_id=cc.company_id AND u.id=cc.owner_user_id WHERE cc.company_id=$1 AND ${where.join(" AND ")} AND cc.pipeline_status IS NOT NULL AND cc.lead_id IS NULL ORDER BY cc.updated_at DESC LIMIT 300`,
          args,
        )
      ).rows;
    });
  }
}
