import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordPlatformEvent } from "../../../infrastructure/outbox/domain-events.js";
import {
  ACTIVITY_KINDS,
  COMPANY_TYPES,
  SOURCES,
  STAGES,
  type ActivityChange,
  type ActivityInput,
  type FeedbackInput,
  type CalendarRange,
  type LeadChange,
  type LeadImport,
  type LeadInput,
} from "./internal-sales.dto.js";

/** The platform user acting: id and the permissions of their role. */
export interface Seller {
  id: string;
  permissions: string[];
}
const SALES_PERMISSIONS = ["sales.leads", "sales.pipeline", "sales.calendar", "sales.tasks"];
const all = (s: Seller) => s.permissions.includes("sales.all");
const may = (s: Seller, p: string) => s.permissions.includes(p);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** Phones are kept in one shape so the same person is never added twice. */
export function salesPhone(value: string) {
  let s = value.replace(/[\s().-]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (/^01[0125][0-9]{8}$/.test(s)) s = "+20" + s.slice(1);
  if (/^20[0-9]{10}$/.test(s)) s = "+" + s;
  if (!/^\+[1-9][0-9]{6,18}$/.test(s))
    throw new BadRequestException(
      "Use + and the country code, then the number",
    );
  return s;
}

const FEEDBACK = "('comment','call','whatsapp','meeting')";
const LEAD = `SELECT l.*,u.name AS owner_name,
  (SELECT e.note FROM platform.sales_lead_events e WHERE e.lead_id=l.id AND e.kind IN ${FEEDBACK} ORDER BY e.created_at DESC LIMIT 1) AS last_comment,
  (SELECT max(e.created_at) FROM platform.sales_lead_events e WHERE e.lead_id=l.id AND e.kind IN ${FEEDBACK}) AS last_comment_at,
  (SELECT min(a.starts_at) FROM platform.sales_activities a WHERE a.lead_id=l.id AND a.done_at IS NULL AND a.cancelled_at IS NULL AND a.starts_at>=now()) AS next_activity_at
  FROM platform.sales_leads l LEFT JOIN platform.users u ON u.id=l.owner_user_id`;
function lead(r: any) {
  return {
    id: r.id,
    fullName: r.full_name,
    companyName: r.company_name,
    phone: r.phone,
    secondPhone: r.second_phone ?? null,
    secondPhoneLabel: r.second_phone_label ?? null,
    email: r.email,
    city: r.city,
    companyType: r.company_type,
    teamSize: r.team_size,
    source: r.source,
    campaign: r.campaign,
    stage: r.stage,
    lostReason: r.lost_reason,
    otherNeed: r.other_need ?? null,
    lastComment: r.last_comment ?? null,
    lastCommentAt: iso(r.last_comment_at),
    notes: r.notes,
    ownerId: r.owner_user_id,
    ownerName: r.owner_name ?? null,
    demoRequestId: r.demo_request_id,
    nextActivityAt: iso(r.next_activity_at),
    stageChangedAt: iso(r.stage_changed_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    version: r.version,
  };
}
const ACTIVITY = `SELECT a.*,l.full_name AS lead_name,l.company_name AS lead_company,u.name AS owner_name
  FROM platform.sales_activities a JOIN platform.sales_leads l ON l.id=a.lead_id LEFT JOIN platform.users u ON u.id=a.owner_user_id`;
function activity(r: any) {
  return {
    id: r.id,
    leadId: r.lead_id,
    leadName: r.lead_name,
    leadCompany: r.lead_company,
    kind: r.kind,
    title: r.title,
    startsAt: iso(r.starts_at),
    durationMinutes: r.duration_minutes,
    notes: r.notes,
    ownerId: r.owner_user_id,
    ownerName: r.owner_name ?? null,
    status: r.cancelled_at ? "cancelled" : r.done_at ? "done" : "open",
    version: r.version,
  };
}

/**
 * A sales-team notification (pushed to their phones by the push worker).
 * Skips the person who acted and anyone no longer active on the sales team.
 */
export async function notifySales(
  c: PoolClient,
  users: (string | null | undefined)[],
  actor: string | null,
  kind: string,
  title: string,
  route: string,
  eventId?: string,
) {
  const ids = [...new Set(users.filter((u): u is string => !!u && u !== actor))];
  if (!ids.length) return;
  await c.query(
    `INSERT INTO platform.sales_notifications(user_id,event_id,kind,title,route)
     SELECT u.id,COALESCE($5::uuid,gen_random_uuid()),$2,left($3,300),$4 FROM platform.users u JOIN platform.roles r ON r.id=u.role_id
     WHERE u.id=ANY($1::uuid[]) AND u.status='active' AND r.archived_at IS NULL AND r.permissions && $6::text[]
     ON CONFLICT DO NOTHING`,
    [ids, kind, title, route, eventId ?? null, SALES_PERMISSIONS],
  );
}
const leadRoute = (id: string) => `/admin/sales-leads?leadId=${id}`;
const STAGE_EN: Record<string, string> = {
  new: "New", contacted: "Contacted", callback: "Callback", no_answer: "No answer", online_meeting: "Online meeting",
  offline_meeting: "Offline meeting", proposal: "Proposal", won: "Won", lost: "Lost", not_interested: "Not interested",
  needs_other_system: "Needs another system", low_budget: "Low budget",
};
async function actorName(c: PoolClient, id: string) {
  return ((await c.query("SELECT name FROM platform.users WHERE id=$1", [id])).rows[0]?.name as string | undefined) ?? "Someone";
}

/** One line on a lead's timeline; actor null = the system (e.g. a website request). */
async function logEvent(
  c: PoolClient,
  leadId: string,
  actor: string | null,
  kind: string,
  note: string | null = null,
  details: Record<string, unknown> = {},
) {
  await c.query(
    "INSERT INTO platform.sales_lead_events(lead_id,kind,note,details,actor_user_id) VALUES ($1,$2,$3,$4,$5)",
    [leadId, kind, note, JSON.stringify(details), actor],
  );
}
function timelineRow(r: any) {
  return {
    id: r.id,
    kind: r.kind,
    note: r.note,
    details: r.details ?? {},
    actorId: r.actor_user_id,
    actor: r.actor_name ?? null,
    at: iso(r.created_at),
  };
}

@Injectable()
export class InternalSalesService {
  constructor(private readonly db: DatabaseService) {}

  /** Leads this seller may open: everything with sales.all, else theirs and the unassigned pool. */
  private scope(s: Seller, args: unknown[], alias = "l") {
    if (all(s)) return "";
    args.push(s.id);
    return ` AND (${alias}.owner_user_id=$${args.length} OR ${alias}.owner_user_id IS NULL)`;
  }

  private async owners(c: PoolClient) {
    return (
      await c.query(
        `SELECT u.id,u.name,u.email FROM platform.users u JOIN platform.roles r ON r.id=u.role_id
         WHERE u.status='active' AND r.archived_at IS NULL AND r.permissions && $1::text[] ORDER BY u.name,u.id`,
        [SALES_PERMISSIONS],
      )
    ).rows;
  }

  /** Who a lead or activity may be given to: anyone on the team with sales.all, else only yourself. */
  private async owner(c: PoolClient, s: Seller, id: string | null | undefined) {
    if (id === undefined || id === null) return id;
    if (id !== s.id && !all(s))
      throw new ForbiddenException("You can only assign leads to yourself");
    if (!(await this.owners(c)).some((o) => o.id === id))
      throw new BadRequestException("Pick an active member of the sales team");
    return id;
  }

  private async find(c: PoolClient, s: Seller, id: string, lock = false) {
    const args: unknown[] = [id];
    const where = this.scope(s, args);
    const r = (
      await c.query(
        `SELECT l.* FROM platform.sales_leads l WHERE l.id=$1 AND l.archived_at IS NULL${where}${lock ? " FOR UPDATE" : ""}`,
        args,
      )
    ).rows[0];
    if (!r) throw new NotFoundException("Lead not found");
    return r;
  }

  /** Phone or email already on an open lead (any owner): the same person is not added twice. */
  private async duplicate(c: PoolClient, phone: string | null, email: string | null, except?: string) {
    if (!phone && !email) return null;
    return (
      await c.query(
        `SELECT id,full_name FROM platform.sales_leads WHERE archived_at IS NULL AND ($1::text IS NOT NULL AND phone=$1 OR $2::text IS NOT NULL AND email=$2) AND ($3::uuid IS NULL OR id<>$3) LIMIT 1`,
        [phone, email, except ?? null],
      )
    ).rows[0] ?? null;
  }

  private event(c: PoolClient, s: Seller, action: string, type: string, id: string, after: Record<string, unknown>, before?: Record<string, unknown>) {
    return recordPlatformEvent(c, {
      actorId: s.id,
      action,
      resourceType: type,
      resourceId: id,
      before,
      after,
      payload: { action, resourceId: id },
    });
  }

  async options(s: Seller) {
    return this.db.platform(async (c) => ({
      stages: STAGES,
      sources: SOURCES,
      companyTypes: COMPANY_TYPES,
      activityKinds: ACTIVITY_KINDS,
      owners: await this.owners(c),
      me: s.id,
      canSeeAll: all(s),
      can: {
        leads: may(s, "sales.leads"),
        pipeline: may(s, "sales.pipeline"),
        calendar: may(s, "sales.calendar"),
        tasks: may(s, "sales.tasks"),
      },
    }));
  }

  async list(
    s: Seller,
    q: { search?: string; stage?: string; ownerId?: string; source?: string; page?: number; limit?: number },
  ) {
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 50));
    return this.db.platform(async (c) => {
      const args: unknown[] = [];
      let where = "l.archived_at IS NULL" + this.scope(s, args);
      if (q.search?.trim()) {
        args.push("%" + q.search.trim().replace(/[\\%_]/g, (m) => "\\" + m) + "%");
        const n = args.length;
        where += ` AND (l.full_name ILIKE $${n} OR l.company_name ILIKE $${n} OR l.phone ILIKE $${n} OR l.second_phone ILIKE $${n} OR l.email ILIKE $${n} OR l.campaign ILIKE $${n})`;
      }
      if (q.ownerId === "none") where += " AND l.owner_user_id IS NULL";
      else if (q.ownerId) {
        args.push(q.ownerId);
        where += ` AND l.owner_user_id=$${args.length}::uuid`;
      }
      if (q.source) {
        args.push(q.source);
        where += ` AND l.source=$${args.length}`;
      }
      // Stage counts follow every filter except the stage itself (the pipeline columns).
      const counts = (
        await c.query(`SELECT l.stage,count(*)::int AS n FROM platform.sales_leads l WHERE ${where} GROUP BY l.stage`, args)
      ).rows;
      const stageArgs = [...args];
      let stageWhere = where;
      if (q.stage) {
        stageArgs.push(q.stage);
        stageWhere += ` AND l.stage=$${stageArgs.length}`;
      }
      const total = (await c.query(`SELECT count(*)::int AS n FROM platform.sales_leads l WHERE ${stageWhere}`, stageArgs)).rows[0].n;
      stageArgs.push(limit, (page - 1) * limit);
      const items = (
        await c.query(
          `${LEAD} WHERE ${stageWhere} ORDER BY l.updated_at DESC,l.id LIMIT $${stageArgs.length - 1} OFFSET $${stageArgs.length}`,
          stageArgs,
        )
      ).rows.map(lead);
      return {
        items,
        total,
        page,
        limit,
        stages: Object.fromEntries(STAGES.map((k) => [k, counts.find((x) => x.stage === k)?.n ?? 0])),
      };
    });
  }

  async detail(s: Seller, id: string) {
    return this.db.platform(async (c) => {
      await this.find(c, s, id);
      const row = (await c.query(`${LEAD} WHERE l.id=$1`, [id])).rows[0];
      const activities = (await c.query(`${ACTIVITY} WHERE a.lead_id=$1 ORDER BY a.starts_at DESC`, [id])).rows.map(activity);
      const timeline = (
        await c.query(
          "SELECT e.*,u.name AS actor_name FROM platform.sales_lead_events e LEFT JOIN platform.users u ON u.id=e.actor_user_id WHERE e.lead_id=$1 ORDER BY e.created_at DESC,e.id LIMIT 200",
          [id],
        )
      ).rows.map(timelineRow);
      const tasks = (
        await c.query(
          `SELECT t.id,t.reference,t.title,t.due_date::text AS due,t.priority,t.status,u.name AS assignee
           FROM platform.sales_tasks t LEFT JOIN platform.users u ON u.id=t.assignee_user_id
           WHERE t.lead_id=$1 AND t.status='open' ORDER BY t.due_date,t.created_at LIMIT 20`,
          [id],
        )
      ).rows.map((t) => ({ id: t.id, reference: t.reference, title: t.title, dueDate: t.due, priority: t.priority, status: t.status, assignee: t.assignee }));
      return { ...lead(row), activities, timeline, tasks };
    });
  }

  async create(s: Seller, b: LeadInput) {
    return this.db.platform(async (c) => {
      const phone = b.phone ? salesPhone(b.phone) : null;
      const second = b.secondPhone ? salesPhone(b.secondPhone) : null;
      const email = b.email?.trim().toLowerCase() || null;
      if (!phone && !email) throw new BadRequestException("Enter a phone number or an email");
      const dup = await this.duplicate(c, phone, email);
      if (dup)
        throw new ConflictException({
          code: "duplicate_lead",
          message: `This phone or email is already on ${dup.full_name}`,
          leadId: dup.id,
        });
      // Without sales.all a new lead is yours unless you leave it in the pool.
      const owner = b.ownerId === undefined ? (all(s) ? null : s.id) : await this.owner(c, s, b.ownerId);
      const r = (
        await c.query(
          `INSERT INTO platform.sales_leads(full_name,company_name,phone,email,city,company_type,team_size,source,campaign,stage,notes,owner_user_id,created_by,other_need,second_phone,second_phone_label)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          [b.fullName, b.companyName ?? null, phone, email, b.city ?? null, b.companyType ?? null, b.teamSize ?? null, b.source ?? "manual", b.campaign ?? null, b.stage ?? "new", b.notes ?? null, owner, s.id, b.otherNeed ?? null, second, second ? (b.secondPhoneLabel ?? null) : null],
        )
      ).rows[0];
      await logEvent(c, r.id, s.id, "created", null, { source: b.source ?? "manual", campaign: b.campaign ?? null });
      await notifySales(c, [owner], s.id, "sales.lead.assigned", `New lead for you: ${b.fullName}${b.companyName ? " · " + b.companyName : ""} · by ${await actorName(c, s.id)}`, leadRoute(r.id));
      await this.event(c, s, "sales_lead.created", "sales_lead", r.id, { stage: b.stage ?? "new", source: b.source ?? "manual", ownerId: owner });
      return lead((await c.query(`${LEAD} WHERE l.id=$1`, [r.id])).rows[0]);
    });
  }

  async update(s: Seller, id: string, b: LeadChange) {
    return this.db.platform(async (c) => {
      const old = await this.find(c, s, id, true);
      if (old.version !== b.version) throw new ConflictException("This lead changed. Refresh first.");
      const fields = Object.keys(b).filter((k) => k !== "version" && (b as any)[k] !== undefined);
      // Pipeline-only members move cards; editing the lead itself needs sales.leads.
      if (!may(s, "sales.leads") && fields.some((k) => !["stage", "lostReason"].includes(k)))
        throw new ForbiddenException("You can only move this lead between stages");
      if (b.fullName === null) throw new BadRequestException("Enter the lead's name");
      const set: string[] = [];
      const args: unknown[] = [id];
      const put = (col: string, v: unknown) => {
        args.push(v);
        set.push(`${col}=$${args.length}`);
      };
      const phone = b.phone === undefined ? undefined : b.phone === null ? null : salesPhone(b.phone);
      const email = b.email === undefined || b.email === null ? b.email : b.email.trim().toLowerCase();
      if ((phone === null || (phone === undefined && !old.phone)) && (email === null || (email === undefined && !old.email)))
        throw new BadRequestException("Keep a phone number or an email");
      if (phone || email) {
        const dup = await this.duplicate(c, phone ?? null, email ?? null, id);
        if (dup)
          throw new ConflictException({ code: "duplicate_lead", message: `This phone or email is already on ${dup.full_name}`, leadId: dup.id });
      }
      if (b.fullName !== undefined) put("full_name", b.fullName);
      if (b.companyName !== undefined) put("company_name", b.companyName);
      if (phone !== undefined) put("phone", phone);
      if (b.secondPhone !== undefined) put("second_phone", b.secondPhone === null ? null : salesPhone(b.secondPhone));
      if (b.secondPhoneLabel !== undefined || b.secondPhone === null)
        put("second_phone_label", b.secondPhone === null ? null : (b.secondPhoneLabel ?? null));
      if (email !== undefined) put("email", email);
      if (b.city !== undefined) put("city", b.city);
      if (b.companyType !== undefined) put("company_type", b.companyType);
      if (b.teamSize !== undefined) put("team_size", b.teamSize);
      if (b.source !== undefined) put("source", b.source);
      if (b.campaign !== undefined) put("campaign", b.campaign);
      if (b.notes !== undefined) put("notes", b.notes);
      if (b.otherNeed !== undefined) put("other_need", b.otherNeed);
      if (b.ownerId !== undefined) put("owner_user_id", await this.owner(c, s, b.ownerId));
      if (b.stage !== undefined && b.stage !== old.stage) {
        if (b.stage === "lost" && !(b.lostReason ?? old.lost_reason))
          throw new BadRequestException("Say why this lead was lost");
        if (b.stage === "needs_other_system" && !(b.otherNeed === undefined ? old.other_need : b.otherNeed))
          throw new BadRequestException("Say what system they need");
        put("stage", b.stage);
        set.push("stage_changed_at=now()");
      }
      // Leaving "lost" clears the reason; otherwise a given reason is kept.
      if (b.stage !== undefined && b.stage !== "lost") set.push("lost_reason=NULL");
      else if (b.lostReason !== undefined) put("lost_reason", b.lostReason);
      if (!set.length) return this.detailIn(c, id);
      await c.query(`UPDATE platform.sales_leads SET ${set.join(",")},version=version+1,updated_at=now() WHERE id=$1`, args);
      if (b.stage !== undefined && b.stage !== old.stage) {
        await logEvent(
          c, id, s.id, "stage",
          b.stage === "lost" ? (b.lostReason ?? old.lost_reason) : b.stage === "needs_other_system" ? (b.otherNeed ?? old.other_need) : null,
          { from: old.stage, to: b.stage },
        );
        // The owner hears when someone else moves their lead.
        if (b.ownerId === undefined || (b.ownerId ?? null) === old.owner_user_id)
          await notifySales(c, [old.owner_user_id], s.id, "sales.lead.stage_changed",
            `${b.fullName ?? old.full_name} is now ${STAGE_EN[b.stage] ?? b.stage} · by ${await actorName(c, s.id)}`, leadRoute(id));
      }
      if (b.ownerId && b.ownerId !== old.owner_user_id)
        await notifySales(c, [b.ownerId], s.id, "sales.lead.assigned",
          `New lead for you: ${b.fullName ?? old.full_name}${(b.companyName ?? old.company_name) ? " · " + (b.companyName ?? old.company_name) : ""} · by ${await actorName(c, s.id)}`, leadRoute(id));
      if (b.ownerId !== undefined && (b.ownerId ?? null) !== old.owner_user_id)
        await logEvent(c, id, s.id, "assign", null, {
          to: b.ownerId ?? null,
          toName: b.ownerId ? ((await c.query("SELECT name FROM platform.users WHERE id=$1", [b.ownerId])).rows[0]?.name ?? null) : null,
        });
      await this.event(
        c,
        s,
        b.stage !== undefined && b.stage !== old.stage ? "sales_lead.stage_changed" : "sales_lead.updated",
        "sales_lead",
        id,
        { fields, stage: b.stage ?? old.stage, ownerId: b.ownerId === undefined ? old.owner_user_id : b.ownerId },
        { stage: old.stage, ownerId: old.owner_user_id },
      );
      return this.detailIn(c, id);
    });
  }

  private async detailIn(c: PoolClient, id: string) {
    return lead((await c.query(`${LEAD} WHERE l.id=$1`, [id])).rows[0]);
  }

  async archive(s: Seller, id: string, b: { version: number }) {
    return this.db.platform(async (c) => {
      const old = await this.find(c, s, id, true);
      if (old.version !== b.version) throw new ConflictException("This lead changed. Refresh first.");
      await c.query("UPDATE platform.sales_leads SET archived_at=now(),version=version+1,updated_at=now() WHERE id=$1", [id]);
      await c.query("UPDATE platform.sales_activities SET cancelled_at=now(),version=version+1,updated_at=now() WHERE lead_id=$1 AND done_at IS NULL AND cancelled_at IS NULL", [id]);
      await this.event(c, s, "sales_lead.archived", "sales_lead", id, { stage: old.stage });
      return { id, archived: true };
    });
  }

  /** Adds a campaign export row by row; rows without a name or contact, or already on a lead, are skipped. */
  async import(s: Seller, b: LeadImport) {
    return this.db.platform(async (c) => {
      const owner = b.ownerId === undefined ? (all(s) ? null : s.id) : await this.owner(c, s, b.ownerId);
      const skipped: { row: number; reason: string }[] = [];
      const seen = new Set<string>();
      let created = 0;
      const text = (v: unknown, max: number) => {
        const t = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
        return t ? t.slice(0, max) : null;
      };
      for (const [i, row] of b.rows.entries()) {
        const name = text(row.fullName ?? row.name, 120);
        let phone: string | null = null;
        const rawPhone = text(row.phone, 40);
        if (rawPhone) {
          try {
            phone = salesPhone(rawPhone);
          } catch {
            skipped.push({ row: i + 1, reason: "invalid_phone" });
            continue;
          }
        }
        const rawEmail = text(row.email, 254)?.toLowerCase() ?? null;
        const email = rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : null;
        if (!name) {
          skipped.push({ row: i + 1, reason: "missing_name" });
          continue;
        }
        if (!phone && !email) {
          skipped.push({ row: i + 1, reason: "missing_contact" });
          continue;
        }
        const keys = [phone && "p:" + phone, email && "e:" + email].filter(Boolean) as string[];
        if (keys.some((k) => seen.has(k)) || (await this.duplicate(c, phone, email))) {
          skipped.push({ row: i + 1, reason: "duplicate" });
          continue;
        }
        keys.forEach((k) => seen.add(k));
        const type = text(row.companyType, 20);
        const size = Number(row.teamSize);
        const added = await c.query(
          `INSERT INTO platform.sales_leads(full_name,company_name,phone,email,city,company_type,team_size,source,campaign,notes,owner_user_id,created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [
            name,
            text(row.companyName ?? row.company, 160),
            phone,
            email,
            text(row.city, 80),
            type && (COMPANY_TYPES as readonly string[]).includes(type) ? type : null,
            Number.isInteger(size) && size >= 0 && size <= 100000 ? size : null,
            b.source ?? "campaign",
            text(row.campaign, 120) ?? b.campaign ?? null,
            text(row.notes, 4000),
            owner,
            s.id,
          ],
        );
        await logEvent(c, added.rows[0].id, s.id, "created", null, { source: b.source ?? "campaign", campaign: text(row.campaign, 120) ?? b.campaign ?? null, imported: true });
        created++;
      }
      await this.event(c, s, "sales_lead.imported", "sales_lead", s.id, { created, skipped: skipped.length, campaign: b.campaign ?? null });
      if (created)
        await notifySales(c, [owner], s.id, "sales.lead.assigned",
          `${created} new ${created === 1 ? "lead" : "leads"} for you${b.campaign ? " · " + b.campaign : ""} · by ${await actorName(c, s.id)}`, "/admin/sales-leads");
      return { created, skipped };
    });
  }

  /** Log what happened (comment, call + outcome, WhatsApp, meeting). Anyone who can open the lead. */
  async feedback(s: Seller, id: string, b: FeedbackInput) {
    return this.db.platform(async (c) => {
      const l = await this.find(c, s, id, true);
      if (b.outcome && b.kind !== "call") throw new BadRequestException("Only a call has an outcome");
      await notifySales(c, [l.owner_user_id], s.id, "sales.lead.commented", `${await actorName(c, s.id)} commented on ${l.full_name}: ${b.note.slice(0, 120)}`, leadRoute(id));
      await logEvent(c, id, s.id, b.kind, b.note, b.outcome ? { outcome: b.outcome } : {});
      await c.query("UPDATE platform.sales_leads SET updated_at=now() WHERE id=$1", [id]);
      await this.event(c, s, "sales_lead.feedback", "sales_lead", id, { kind: b.kind, outcome: b.outcome ?? null });
      return { ok: true };
    }).then(() => this.detail(s, id));
  }

  async calendar(s: Seller, q: CalendarRange) {
    const from = new Date(q.from),
      to = new Date(q.to);
    if (!(to > from) || to.getTime() - from.getTime() > 62 * 86400000)
      throw new BadRequestException("Pick a range of up to two months");
    return this.db.platform(async (c) => {
      const args: unknown[] = [from, to];
      let where = "a.starts_at>=$1 AND a.starts_at<$2 AND a.cancelled_at IS NULL AND l.archived_at IS NULL";
      if (!all(s)) {
        args.push(s.id);
        where += ` AND a.owner_user_id=$${args.length}`;
      } else if (q.ownerId) {
        args.push(q.ownerId);
        where += ` AND a.owner_user_id=$${args.length}`;
      }
      return { items: (await c.query(`${ACTIVITY} WHERE ${where} ORDER BY a.starts_at,a.id`, args)).rows.map(activity) };
    });
  }

  async addActivity(s: Seller, b: ActivityInput) {
    return this.db.platform(async (c) => {
      const l = await this.find(c, s, b.leadId, true);
      const owner = (await this.owner(c, s, b.ownerId ?? s.id)) as string;
      const r = (
        await c.query(
          `INSERT INTO platform.sales_activities(lead_id,kind,title,starts_at,duration_minutes,notes,owner_user_id,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [l.id, b.kind, b.title, b.startsAt, b.durationMinutes ?? 30, b.notes ?? null, owner, s.id],
        )
      ).rows[0];
      await notifySales(c, [owner], s.id, "sales.activity.booked",
        `${await actorName(c, s.id)} booked a ${b.kind.replace("_", "-")} for you with ${l.full_name} · ${new Date(b.startsAt).toLocaleString("en-GB", { timeZone: "Africa/Cairo", dateStyle: "medium", timeStyle: "short" })}`,
        "/admin/sales-calendar");
      // Booking a demo moves an early lead to Online meeting; an unassigned lead goes to whoever booked it.
      if (b.kind === "demo" && ["new", "contacted", "callback", "no_answer"].includes(l.stage))
        await c.query("UPDATE platform.sales_leads SET stage='online_meeting',stage_changed_at=now(),version=version+1,updated_at=now() WHERE id=$1", [l.id]);
      if (!l.owner_user_id)
        await c.query("UPDATE platform.sales_leads SET owner_user_id=$2,version=version+1,updated_at=now() WHERE id=$1", [l.id, owner]);
      await logEvent(c, l.id, s.id, "scheduled", b.title, { kind: b.kind, startsAt: b.startsAt, activityId: r.id });
      await this.event(c, s, "sales_activity.created", "sales_activity", r.id, { leadId: l.id, kind: b.kind, startsAt: b.startsAt });
      return activity((await c.query(`${ACTIVITY} WHERE a.id=$1`, [r.id])).rows[0]);
    });
  }

  async changeActivity(s: Seller, id: string, b: ActivityChange) {
    return this.db.platform(async (c) => {
      const a = (await c.query("SELECT * FROM platform.sales_activities WHERE id=$1 FOR UPDATE", [id])).rows[0];
      if (!a || (!all(s) && a.owner_user_id !== s.id)) throw new NotFoundException("Activity not found");
      if (a.version !== b.version) throw new ConflictException("This activity changed. Refresh first.");
      const set: string[] = [];
      const args: unknown[] = [id];
      const put = (col: string, v: unknown) => {
        args.push(v);
        set.push(`${col}=$${args.length}`);
      };
      if (b.title !== undefined) put("title", b.title);
      if (b.startsAt !== undefined) put("starts_at", b.startsAt);
      if (b.durationMinutes !== undefined) put("duration_minutes", b.durationMinutes);
      if (b.notes !== undefined) put("notes", b.notes);
      if (b.status === "done") set.push("done_at=coalesce(done_at,now())", "cancelled_at=NULL");
      if (b.status === "cancelled") set.push("cancelled_at=coalesce(cancelled_at,now())", "done_at=NULL");
      if (b.status === "open") set.push("done_at=NULL", "cancelled_at=NULL");
      if (set.length) {
        await c.query(`UPDATE platform.sales_activities SET ${set.join(",")},version=version+1,updated_at=now() WHERE id=$1`, args);
        await this.event(c, s, "sales_activity.updated", "sales_activity", id, { status: b.status ?? null, startsAt: b.startsAt ?? null });
      }
      return activity((await c.query(`${ACTIVITY} WHERE a.id=$1`, [id])).rows[0]);
    });
  }

  /** A website demo request opens a lead in the shared pool (same transaction as the request). */
  static async fromDemoRequest(
    c: PoolClient,
    r: { id: string; fullName: string; companyName: string; email: string; phone: string },
  ) {
    let phone: string | null = null;
    try {
      phone = salesPhone(r.phone);
    } catch {
      phone = r.phone.slice(0, 32);
    }
    const email = r.email.trim().toLowerCase();
    const existing = (
      await c.query("SELECT id FROM platform.sales_leads WHERE archived_at IS NULL AND (phone=$1 OR email=$2) LIMIT 1", [phone, email])
    ).rows[0];
    if (existing) {
      await logEvent(c, existing.id, null, "comment", "Asked for a demo again on the website.", { demoRequestId: r.id });
      return existing.id as string;
    }
    const id = (
      await c.query(
        `INSERT INTO platform.sales_leads(full_name,company_name,phone,email,source,demo_request_id) VALUES ($1,$2,$3,$4,'website',$5) RETURNING id`,
        [r.fullName.slice(0, 120), r.companyName.slice(0, 160), phone, email, r.id],
      )
    ).rows[0].id as string;
    await logEvent(c, id, null, "created", null, { source: "website", demoRequestId: r.id });
    const leads = (
      await c.query(
        "SELECT u.id FROM platform.users u JOIN platform.roles ro ON ro.id=u.role_id WHERE u.status='active' AND ro.archived_at IS NULL AND 'sales.all'=ANY(ro.permissions)",
      )
    ).rows.map((x) => x.id as string);
    await notifySales(c, leads, null, "sales.lead.website", `New demo request: ${r.fullName}${r.companyName ? " · " + r.companyName : ""}`, leadRoute(id));
    return id;
  }
}
