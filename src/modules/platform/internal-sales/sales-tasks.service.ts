import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordPlatformEvent } from "../../../infrastructure/outbox/domain-events.js";
import { notifySales, type Seller } from "./internal-sales.service.js";
import { TASK_GROUPS, type SalesTaskInput, type SalesTaskQuery, type SalesTaskStatus, type SalesTaskUpdate } from "./sales-tasks.dto.js";

const all = (s: Seller) => s.permissions.includes("sales.all");
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const SALES_PERMISSIONS = ["sales.leads", "sales.pipeline", "sales.calendar", "sales.tasks"];
/** Same day buckets as company tasks; "today" is Cairo time. */
const TODAY = "(now() AT TIME ZONE 'Africa/Cairo')::date";
const BUCKET = `CASE WHEN t.due_date<${TODAY} THEN 'overdue' WHEN t.due_date=${TODAY} THEN 'today' WHEN t.due_date=${TODAY}+1 THEN 'tomorrow' WHEN t.due_date<=${TODAY}+7 THEN 'week' ELSE 'later' END`;
const SELECT = `SELECT t.*,t.due_date::text AS due_day,${BUCKET} AS grp,l.full_name AS lead_name,l.company_name AS lead_company,l.archived_at AS lead_archived_at,
  a.name AS assignee_name,cb.name AS creator_name,fb.name AS finisher_name
  FROM platform.sales_tasks t
  LEFT JOIN platform.sales_leads l ON l.id=t.lead_id
  LEFT JOIN platform.users a ON a.id=t.assignee_user_id
  LEFT JOIN platform.users cb ON cb.id=t.created_by
  LEFT JOIN platform.users fb ON fb.id=t.completed_by`;
function task(r: any) {
  return {
    id: r.id,
    reference: r.reference,
    title: r.title,
    description: r.description,
    lead: r.lead_id ? { id: r.lead_id, name: r.lead_name, company: r.lead_company, archivedAt: iso(r.lead_archived_at) } : null,
    assignee: r.assignee_user_id ? { id: r.assignee_user_id, name: r.assignee_name } : null,
    dueDate: r.due_day,
    group: r.grp,
    overdue: r.status === "open" && r.grp === "overdue",
    priority: r.priority,
    status: r.status,
    cancelReason: r.cancel_reason,
    version: r.version,
    completedAt: iso(r.completed_at),
    completedBy: r.completed_by ? { id: r.completed_by, name: r.finisher_name } : null,
    createdBy: r.created_by ? { id: r.created_by, name: r.creator_name } : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** Internal sales tasks. Without sales.all you see tasks on you or that you made, and assign only to yourself. */
@Injectable()
export class SalesTasksService {
  constructor(private readonly db: DatabaseService) {}

  private scope(s: Seller, args: unknown[]) {
    if (all(s)) return "";
    args.push(s.id);
    return ` AND (t.assignee_user_id=$${args.length} OR t.created_by=$${args.length})`;
  }
  private async team(c: PoolClient) {
    return (
      await c.query(
        `SELECT u.id,u.name FROM platform.users u JOIN platform.roles r ON r.id=u.role_id
         WHERE u.status='active' AND r.archived_at IS NULL AND r.permissions && $1::text[] ORDER BY u.name,u.id`,
        [SALES_PERMISSIONS],
      )
    ).rows as { id: string; name: string }[];
  }
  private async assignee(c: PoolClient, s: Seller, id: string | null | undefined) {
    if (id === undefined || id === null) return id;
    if (id !== s.id && !all(s)) throw new ForbiddenException("You can only assign tasks to yourself");
    if (!(await this.team(c)).some((u) => u.id === id)) throw new BadRequestException("Pick an active member of the sales team");
    return id;
  }
  /** A task may point at a lead the person can open (theirs or the pool, or any with sales.all). */
  private async lead(c: PoolClient, s: Seller, id: string | null | undefined) {
    if (id === undefined || id === null) return id;
    const args: unknown[] = [id];
    let where = "";
    if (!all(s)) {
      args.push(s.id);
      where = " AND (owner_user_id=$2 OR owner_user_id IS NULL)";
    }
    const r = (await c.query(`SELECT id,full_name FROM platform.sales_leads WHERE id=$1 AND archived_at IS NULL${where}`, args)).rows[0];
    if (!r) throw new NotFoundException("Lead not found");
    return r as { id: string; full_name: string };
  }
  private async find(c: PoolClient, s: Seller, id: string, lock = false) {
    const args: unknown[] = [id];
    const where = this.scope(s, args);
    const r = (await c.query(`SELECT t.* FROM platform.sales_tasks t WHERE t.id=$1${where}${lock ? " FOR UPDATE" : ""}`, args)).rows[0];
    if (!r) throw new NotFoundException("Task not found");
    return r;
  }
  private async log(c: PoolClient, s: Seller, t: { id: string; lead_id: string | null; title: string }, kind: string, note: string | null = null) {
    await c.query("INSERT INTO platform.sales_task_events(task_id,kind,note,actor_user_id) VALUES ($1,$2,$3,$4)", [t.id, kind, note, s.id]);
    if (t.lead_id && ["created", "completed", "cancelled"].includes(kind))
      await c.query("INSERT INTO platform.sales_lead_events(lead_id,kind,note,details,actor_user_id) VALUES ($1,'task',$2,$3,$4)", [
        t.lead_id,
        t.title,
        JSON.stringify({ taskId: t.id, action: kind }),
        s.id,
      ]);
    await recordPlatformEvent(c, {
      actorId: s.id,
      action: "sales_task." + kind,
      resourceType: "sales_task",
      resourceId: t.id,
      after: { kind, leadId: t.lead_id },
      payload: { action: "sales_task." + kind, resourceId: t.id },
    });
  }
  private async one(c: PoolClient, id: string) {
    return task((await c.query(`${SELECT} WHERE t.id=$1`, [id])).rows[0]);
  }

  async options(s: Seller) {
    return this.db.platform(async (c) => {
      const team = await this.team(c);
      return {
        me: s.id,
        canAssign: all(s),
        assignees: all(s) ? team : team.filter((u) => u.id === s.id),
        today: (await c.query(`SELECT ${TODAY}::text AS d`)).rows[0].d as string,
      };
    });
  }

  async list(s: Seller, q: SalesTaskQuery) {
    return this.db.platform(async (c) => {
      const args: unknown[] = [];
      let where = "WHERE TRUE" + this.scope(s, args);
      const status = ["open", "done", "cancelled", "all"].includes(q.status ?? "") ? q.status : "open";
      if (status !== "all") {
        args.push(status);
        where += ` AND t.status=$${args.length}`;
      }
      if (q.assigneeId === "none") where += " AND t.assignee_user_id IS NULL";
      else if (q.assigneeId && /^[0-9a-f-]{36}$/i.test(q.assigneeId)) {
        args.push(q.assigneeId);
        where += ` AND t.assignee_user_id=$${args.length}`;
      }
      if (q.leadId && /^[0-9a-f-]{36}$/i.test(q.leadId)) {
        args.push(q.leadId);
        where += ` AND t.lead_id=$${args.length}`;
      }
      if (q.q?.trim()) {
        args.push("%" + q.q.trim().replace(/[\\%_]/g, "\\$&") + "%");
        where += ` AND (t.title ILIKE $${args.length} OR t.reference ILIKE $${args.length} OR l.full_name ILIKE $${args.length} OR l.company_name ILIKE $${args.length})`;
      }
      const from = `FROM platform.sales_tasks t LEFT JOIN platform.sales_leads l ON l.id=t.lead_id ${where}`;
      // Bucket counts (open tasks) and per-person load, before the bucket filter.
      const counts = (await c.query(`SELECT ${BUCKET} AS g,count(*)::int AS n ${from} AND t.status='open' GROUP BY 1`, args)).rows;
      const load = (
        await c.query(
          `SELECT t.assignee_user_id AS id,u.name,count(*)::int AS open ${from.replace("LEFT JOIN platform.sales_leads l", "LEFT JOIN platform.users u ON u.id=t.assignee_user_id LEFT JOIN platform.sales_leads l")} AND t.status='open' GROUP BY 1,2 ORDER BY 3 DESC LIMIT 20`,
          args,
        )
      ).rows;
      let filtered = where;
      if ((TASK_GROUPS as readonly string[]).includes(q.group ?? "")) {
        args.push(q.group);
        filtered += ` AND ${BUCKET}=$${args.length}`;
      }
      const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);
      const total = (await c.query(`SELECT count(*)::int AS n FROM platform.sales_tasks t LEFT JOIN platform.sales_leads l ON l.id=t.lead_id ${filtered}`, args)).rows[0].n;
      args.push(limit, (page - 1) * limit);
      const rows = (
        await c.query(
          `${SELECT} ${filtered} ORDER BY (t.status='open') DESC,t.due_date,CASE t.priority WHEN 'high' THEN 0 WHEN 'med' THEN 1 ELSE 2 END,t.created_at LIMIT $${args.length - 1} OFFSET $${args.length}`,
          args,
        )
      ).rows;
      const summary: Record<string, unknown> = Object.fromEntries(TASK_GROUPS.map((g) => [g, counts.find((x) => x.g === g)?.n ?? 0]));
      summary.all = counts.reduce((n, x) => n + x.n, 0);
      summary.byAssignee = load;
      return {
        items: rows.map(task),
        total,
        page,
        summary,
        today: (await c.query(`SELECT ${TODAY}::text AS d`)).rows[0].d as string,
      };
    });
  }

  async detail(s: Seller, id: string) {
    return this.db.platform(async (c) => {
      await this.find(c, s, id);
      const history = (
        await c.query(
          "SELECT e.id,e.kind,e.note,e.created_at,u.name AS actor FROM platform.sales_task_events e LEFT JOIN platform.users u ON u.id=e.actor_user_id WHERE e.task_id=$1 ORDER BY e.created_at DESC LIMIT 100",
          [id],
        )
      ).rows.map((r) => ({ id: r.id, kind: r.kind, note: r.note, actor: r.actor, at: iso(r.created_at) }));
      return { ...(await this.one(c, id)), history };
    });
  }

  async create(s: Seller, b: SalesTaskInput) {
    return this.db.platform(async (c) => {
      const lead = await this.lead(c, s, b.leadId);
      // Without a choice, a task is on whoever made it.
      const who = b.assigneeId === undefined ? s.id : await this.assignee(c, s, b.assigneeId);
      if (who === null && !all(s)) throw new ForbiddenException("You can only assign tasks to yourself");
      const r = (
        await c.query(
          `INSERT INTO platform.sales_tasks(title,description,lead_id,assignee_user_id,due_date,priority,created_by)
           VALUES ($1,$2,$3,$4,COALESCE($5::date,${TODAY}),$6,$7) RETURNING id,lead_id,title`,
          [b.title, b.description ?? "", lead?.id ?? null, who, b.dueDate ?? null, b.priority ?? "med", s.id],
        )
      ).rows[0];
      await this.log(c, s, r, "created");
      await notifySales(c, [who], s.id, "sales.task.assigned", `New task for you: ${b.title} · due ${b.dueDate ?? "today"}`, "/admin/sales-tasks");
      return this.one(c, r.id);
    });
  }

  async update(s: Seller, id: string, b: SalesTaskUpdate) {
    return this.db.platform(async (c) => {
      const old = await this.find(c, s, id, true);
      if (old.version !== b.version) throw new ConflictException("This task changed. Reload and try again.");
      if (old.status !== "open") throw new BadRequestException("Reopen the task to edit it");
      const lead = b.leadId === undefined ? undefined : await this.lead(c, s, b.leadId);
      const who = b.assigneeId === undefined ? undefined : await this.assignee(c, s, b.assigneeId);
      if (who === null && !all(s)) throw new ForbiddenException("You can only assign tasks to yourself");
      await c.query(
        `UPDATE platform.sales_tasks SET title=$2,description=COALESCE($3,description),
           lead_id=CASE WHEN $4::boolean THEN $5::uuid ELSE lead_id END,
           assignee_user_id=CASE WHEN $6::boolean THEN $7::uuid ELSE assignee_user_id END,
           due_date=COALESCE($8::date,due_date),priority=COALESCE($9,priority),version=version+1,updated_at=now() WHERE id=$1`,
        [id, b.title, b.description ?? null, lead !== undefined, lead?.id ?? null, who !== undefined, who ?? null, b.dueDate ?? null, b.priority ?? null],
      );
      await this.log(c, s, { id, lead_id: lead === undefined ? old.lead_id : (lead?.id ?? null), title: b.title }, "updated");
      const t = await this.one(c, id);
      if (who && who !== old.assignee_user_id)
        await notifySales(c, [who], s.id, "sales.task.assigned", `New task for you: ${b.title} · due ${t.dueDate}`, "/admin/sales-tasks");
      return t;
    });
  }

  async status(s: Seller, id: string, b: SalesTaskStatus) {
    return this.db.platform(async (c) => {
      const old = await this.find(c, s, id, true);
      if (old.version !== b.version) throw new ConflictException("This task changed. Reload and try again.");
      if (b.action === "complete") {
        if (old.status !== "open") throw new BadRequestException("Only an open task can be completed");
        await c.query("UPDATE platform.sales_tasks SET status='done',completed_at=now(),completed_by=$2,version=version+1,updated_at=now() WHERE id=$1", [id, s.id]);
        await this.log(c, s, old, "completed");
      } else if (b.action === "reopen") {
        if (old.status === "open") throw new BadRequestException("This task is already open");
        await c.query("UPDATE platform.sales_tasks SET status='open',completed_at=NULL,completed_by=NULL,cancel_reason=NULL,version=version+1,updated_at=now() WHERE id=$1", [id]);
        await this.log(c, s, old, "reopened");
      } else {
        if (old.status !== "open") throw new BadRequestException("Only an open task can be cancelled");
        if (!b.reason || b.reason.length < 10) throw new BadRequestException("Say why (10+ characters)");
        await c.query("UPDATE platform.sales_tasks SET status='cancelled',cancel_reason=$2,version=version+1,updated_at=now() WHERE id=$1", [id, b.reason]);
        await this.log(c, s, old, "cancelled", b.reason);
      }
      return this.one(c, id);
    });
  }
}
