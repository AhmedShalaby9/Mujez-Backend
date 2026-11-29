import { canSee, visibleUsers } from "../../../common/auth/visibility.js";
import {
  allowedProjects,
  clientProjectSql,
} from "../../office/office-projects.js";
import {
  isOfficeCompany,
  officeMembers,
  officeRelatedRow,
  officeClientLink,
} from "../office-links.js";
import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { SalesService, ownWhere } from "../leads/sales.service.js";
import {
  type EventQuery,
  type EventInput,
  type EventUpdate,
  type EventStatus,
} from "./calendar.dto.js";
const SELECT = `SELECT e.*,u.name AS owner_name,ct.public_id AS contact_ref,ct.name AS contact_name,l.public_id AS lead_ref,l.name AS lead_name,ct.owner_user_id AS contact_owner,oc.code AS office_client_ref,oc.name AS office_client_name,oc.owner_id AS office_client_owner,oc.needs AS office_client_needs FROM tenant.events e LEFT JOIN tenant.users u ON u.company_id=e.company_id AND u.id=e.owner_user_id LEFT JOIN tenant.contacts ct ON ct.company_id=e.company_id AND ct.id=e.contact_id LEFT JOIN tenant.leads l ON l.company_id=e.company_id AND l.id=e.lead_id LEFT JOIN tenant.office_clients oc ON oc.company_id=e.company_id AND oc.id=e.office_client_id`;
const iso = (v: any) => (v ? new Date(v).toISOString() : null);
export function eventDto(e: any) {
  return {
    id: e.id,
    reference: e.public_id,
    type: e.type,
    title: e.title,
    startsAt: iso(e.starts_at),
    endsAt: iso(e.ends_at),
    place: e.place,
    contact: e.contact_id
      ? { id: e.contact_id, reference: e.contact_ref, name: e.contact_name }
      : null,
    lead: e.office_client_id
      ? {
          id: e.office_client_id,
          reference: e.office_client_ref,
          name: { en: e.office_client_name, ar: e.office_client_name },
          kind: "office_client",
        }
      : e.lead_id
        ? { id: e.lead_id, reference: e.lead_ref, name: e.lead_name }
        : null,
    owner: e.owner_user_id ? { id: e.owner_user_id, name: e.owner_name } : null,
    notes: e.notes,
    status: e.status,
    outcome: e.outcome,
    version: e.version,
    createdAt: iso(e.created_at),
    updatedAt: iso(e.updated_at),
    sample: !!e.seed_key,
  };
}
@Injectable()
export class CalendarService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}
  async row(
    c: PoolClient,
    p: Principal,
    id: string,
    lock = false,
    office = false,
  ) {
    const row = (
      await c.query(
        SELECT +
          " WHERE e.company_id=$1 AND e.id=$2" +
          (lock ? " FOR UPDATE OF e" : ""),
        [p.companyId, id],
      )
    ).rows[0];
    const members = office ? await officeMembers(c, p) : null;
    if (
      !row ||
      (office
        ? row.lead_id !== null ||
          (members !== null && !members.includes(row.owner_user_id))
        : !!row.office_client_id || !canSee(p, row.owner_user_id))
    )
      throw new NotFoundException("Event not found");
    return office
      ? officeRelatedRow(row, members, p, await allowedProjects(c, p))
      : row;
  }
  async options(p: Principal) {
    await this.sales.access(p, "calendar.read");
    if (await isOfficeCompany(this.db, p))
      return this.db.tenant(p.companyId!, async (c) => {
        const members = await officeMembers(c, p);
        const clientArgs: unknown[] = [p.companyId, members];
        const clientChoices =
          "SELECT id,code AS reference,jsonb_build_object('en',name,'ar',name) AS name FROM tenant.office_clients WHERE company_id=$1 AND ($2::uuid[] IS NULL OR owner_id=ANY($2::uuid[])) AND " +
          clientProjectSql(
            "office_clients",
            await allowedProjects(c, p),
            clientArgs,
          ) +
          " ORDER BY created_at DESC,id LIMIT 1000";
        return {
          owners: (
            await c.query(
              "SELECT id,name FROM tenant.users WHERE company_id=$1 AND status='active' AND deleted_at IS NULL AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[])) AND role_id IN(SELECT id FROM tenant.roles WHERE company_id=$1 AND 'leads.read'=ANY(permissions)) ORDER BY name,id LIMIT 1000",
              [p.companyId, members],
            )
          ).rows,
          contacts: p.permissions.includes("contacts.read")
            ? (
                await c.query(
                  "SELECT id,public_id AS reference,name FROM tenant.contacts WHERE company_id=$1 AND archived_at IS NULL AND ($2::uuid IS NULL OR owner_user_id=$2) ORDER BY created_at DESC,id LIMIT 1000",
                  [p.companyId, p.scope === "company" ? null : p.id],
                )
              ).rows
            : [],
          leads: p.permissions.includes("leads.read")
            ? (await c.query(clientChoices, clientArgs)).rows
            : [],
          canManage: p.permissions.includes("calendar.manage"),
        };
      });
    return this.db.tenant(p.companyId!, async (c) => ({
      owners: (
        await c.query(
          "SELECT id,name FROM tenant.users WHERE company_id=$1 AND status='active' AND deleted_at IS NULL AND role_id IN(SELECT id FROM tenant.roles WHERE company_id=$1 AND 'leads.read'=ANY(permissions)) AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[])) ORDER BY name,id LIMIT 1000",
          [p.companyId, p.scope === "team" ? visibleUsers(p) : null],
        )
      ).rows,
      contacts: p.permissions.includes("contacts.read")
        ? (
            await c.query(
              "SELECT id,public_id AS reference,name FROM tenant.contacts WHERE company_id=$1 AND archived_at IS NULL AND ($2::uuid[] IS NULL OR owner_user_id=ANY($2::uuid[])) ORDER BY created_at DESC,id LIMIT 1000",
              [p.companyId, visibleUsers(p)],
            )
          ).rows
        : [],
      leads: p.permissions.includes("leads.read")
        ? (
            await c.query(
              "SELECT id,public_id AS reference,name FROM tenant.leads WHERE company_id=$1 AND archived_at IS NULL AND ($2::uuid[] IS NULL OR owner_user_id=ANY($2::uuid[])) ORDER BY created_at DESC,id LIMIT 1000",
              [p.companyId, visibleUsers(p)],
            )
          ).rows
        : [],
      canManage: p.permissions.includes("calendar.manage"),
    }));
  }
  async list(p: Principal, q: EventQuery) {
    await this.sales.access(p, "calendar.read");
    const office = await isOfficeCompany(this.db, p);
    const from = new Date(q.from),
      to = new Date(q.to);
    if (
      !Number.isFinite(from.getTime()) ||
      !Number.isFinite(to.getTime()) ||
      to <= from
    )
      throw new BadRequestException("Choose a valid date window");
    if (to.getTime() - from.getTime() > 45 * 86400000)
      throw new BadRequestException("Window cannot exceed 45 days");
    return this.db.tenant(
      p.companyId!,
      async (c) => {
        const args: any[] = [p.companyId, from.toISOString(), to.toISOString()],
          where = ["e.company_id=$1", "e.starts_at<$3", "e.ends_at>$2"];
        const members = office ? await officeMembers(c, p) : null;
        if (office) {
          where.push("e.lead_id IS NULL");
          if (members !== null) {
            args.push(members);
            where.push("e.owner_user_id=ANY($" + args.length + "::uuid[])");
          }
        }
        if (!office) where.push("e.office_client_id IS NULL");
        const own = office ? "" : ownWhere(p, args, "e.owner_user_id");
        if (own) where.push(own);
        if (q.type) {
          args.push(q.type);
          where.push("e.type=$" + args.length);
        }
        if (q.ownerId) {
          args.push(q.ownerId);
          where.push("e.owner_user_id=$" + args.length);
        }
        const rows = (
          await c.query(
            SELECT +
              " WHERE " +
              where.join(" AND ") +
              " ORDER BY e.starts_at,e.id LIMIT 1000",
            args,
          )
        ).rows;
        const projects = office ? await allowedProjects(c, p) : null;
        return {
          items: rows.map((r) =>
            eventDto(office ? officeRelatedRow(r, members, p, projects) : r),
          ),
          from: q.from,
          to: q.to,
        };
      },
      true,
    );
  }
  async detail(p: Principal, id: string) {
    await this.sales.access(p, "calendar.read");
    const office = await isOfficeCompany(this.db, p);
    return this.db.tenant(p.companyId!, async (c) =>
      eventDto(await this.row(c, p, id, false, office)),
    );
  }
  check(row: any, version: number) {
    if (row.version !== version)
      throw new ConflictException(
        "Event changed. Refresh before trying again.",
      );
  }
  snapshot(e: any) {
    return {
      type: e.type,
      title: e.title,
      startsAt: iso(e.starts_at),
      endsAt: iso(e.ends_at),
      place: e.place,
      contactId: e.contact_id,
      leadId: e.office_client_id ?? e.lead_id,
      ownerId: e.owner_user_id,
      status: e.status,
    };
  }
  async event(
    c: PoolClient,
    p: Principal,
    row: any,
    kind: string,
    before?: any,
  ) {
    await recordTenantEvent(c, {
      companyId: p.companyId!,
      actorId: p.id,
      action: kind,
      resourceType: "event",
      resourceId: row.id,
      before: before ? this.snapshot(before) : undefined,
      after: this.snapshot(row),
      payload: { eventId: row.id, kind },
    });
  }
  private async validateLinks(
    c: PoolClient,
    p: Principal,
    b: {
      contactId?: string | null;
      leadId?: string | null;
      ownerId?: string | null;
    },
    office = false,
  ) {
    if (office) {
      const members = await officeMembers(c, p);
      if (b.ownerId && members !== null && !members.includes(b.ownerId))
        throw new ForbiddenException("Assignment outside your team");
      if (b.leadId) await officeClientLink(c, p, b.leadId, b.ownerId ?? p.id);
      if (b.contactId) {
        const contact = (
          await c.query(
            "SELECT owner_user_id FROM tenant.contacts WHERE company_id=$1 AND id=$2 AND archived_at IS NULL",
            [p.companyId, b.contactId],
          )
        ).rows[0];
        if (
          !contact ||
          (p.scope !== "company" && contact.owner_user_id !== p.id) ||
          (b.ownerId &&
            b.ownerId !== p.id &&
            contact.owner_user_id !== b.ownerId)
        )
          throw new BadRequestException(
            "Choose an accessible contact for this event owner",
          );
      }
    }
    if (b.contactId) {
      if (!p.permissions.includes("contacts.read"))
        throw new BadRequestException(
          "Contact access is required to link an event",
        );
      if (
        !(
          await c.query(
            "SELECT id FROM tenant.contacts WHERE company_id=$1 AND id=$2 AND archived_at IS NULL",
            [p.companyId, b.contactId],
          )
        ).rowCount
      )
        throw new BadRequestException(
          "Choose an active contact from this company",
        );
    }
    if (!office && b.leadId) {
      if (!p.permissions.includes("leads.read"))
        throw new BadRequestException(
          "Lead access is required to link an event",
        );
      if (
        !(
          await c.query(
            "SELECT id FROM tenant.leads WHERE company_id=$1 AND id=$2 AND archived_at IS NULL AND ($3::uuid[] IS NULL OR owner_user_id=ANY($3::uuid[]))",
            [p.companyId, b.leadId, visibleUsers(p)],
          )
        ).rowCount
      )
        throw new BadRequestException(
          "Choose an active lead from this company",
        );
    }
    if (!office && b.ownerId && !canSee(p, b.ownerId))
      throw new ForbiddenException();
    if (
      b.ownerId &&
      !(
        await c.query(
          "SELECT id FROM tenant.users WHERE company_id=$1 AND id=$2 AND status='active' AND deleted_at IS NULL AND role_id IN(SELECT id FROM tenant.roles WHERE company_id=$1 AND 'leads.read'=ANY(permissions))",
          [p.companyId, b.ownerId],
        )
      ).rowCount
    )
      throw new BadRequestException("Choose an active owner from this company");
  }
  private window(b: { startsAt: string; endsAt: string }) {
    const starts = new Date(b.startsAt),
      ends = new Date(b.endsAt);
    if (
      !Number.isFinite(starts.getTime()) ||
      !Number.isFinite(ends.getTime()) ||
      ends <= starts
    )
      throw new BadRequestException("End time must be after the start time");
    return { starts, ends };
  }
  async create(p: Principal, b: EventInput) {
    const office = await isOfficeCompany(this.db, p);
    return this.sales.write(
      p,
      "calendar.manage",
      "event.create",
      b,
      async (c) => {
        const { starts, ends } = this.window(b);
        const ownerId = b.ownerId ?? p.id;
        await this.validateLinks(
          c,
          p,
          {
            contactId: b.contactId,
            leadId: b.leadId,
            ownerId,
          },
          office,
        );
        const row = (
          await c.query(
            `INSERT INTO tenant.events(company_id,public_id,type,title,starts_at,ends_at,place,contact_id,lead_id,owner_user_id,notes,office_client_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
            [
              p.companyId,
              "EV-" + randomBytes(6).toString("hex").toUpperCase(),
              b.type,
              { en: b.title, ar: b.titleAr ?? b.title },
              starts.toISOString(),
              ends.toISOString(),
              b.place ?? "",
              b.contactId ?? null,
              office ? null : (b.leadId ?? null),
              ownerId,
              b.notes ?? "",
              office ? (b.leadId ?? null) : null,
            ],
          )
        ).rows[0];
        const fresh = await this.row(c, p, row.id, false, office);
        await this.event(c, p, fresh, "event.created");
        return eventDto(fresh);
      },
    );
  }
  async update(p: Principal, id: string, b: EventUpdate) {
    const office = await isOfficeCompany(this.db, p);
    return this.sales.write(
      p,
      "calendar.manage",
      "event.update:" + id,
      b,
      async (c) => {
        const old = await this.row(c, p, id, true, office);
        this.check(old, b.version);
        if (old.status !== "scheduled")
          throw new ConflictException("Reopen this event before editing it");
        const { starts, ends } = this.window(b);
        const ownerId = b.ownerId ?? old.owner_user_id;
        await this.validateLinks(
          c,
          p,
          {
            contactId: b.contactId,
            leadId: b.leadId,
            ownerId,
          },
          office,
        );
        await c.query(
          `UPDATE tenant.events SET type=$3,title=$4,starts_at=$5,ends_at=$6,place=$7,contact_id=$8,lead_id=$9,owner_user_id=$10,notes=$11,office_client_id=$12,version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2`,
          [
            p.companyId,
            id,
            b.type,
            { en: b.title, ar: b.titleAr ?? b.title },
            starts.toISOString(),
            ends.toISOString(),
            b.place ?? "",
            b.contactId ?? null,
            office ? null : (b.leadId ?? null),
            ownerId,
            b.notes ?? "",
            office ? (b.leadId ?? null) : null,
          ],
        );
        const fresh = await this.row(c, p, id, false, office);
        await this.event(c, p, fresh, "event.updated", old);
        return eventDto(fresh);
      },
    );
  }
  async status(p: Principal, id: string, b: EventStatus) {
    const office = await isOfficeCompany(this.db, p);
    return this.sales.write(
      p,
      "calendar.manage",
      "event.status:" + id,
      b,
      async (c) => {
        const old = await this.row(c, p, id, true, office);
        this.check(old, b.version);
        const next = b.action === "reopen" ? "scheduled" : b.action;
        if (
          b.action === "reopen"
            ? old.status === "scheduled"
            : old.status !== "scheduled"
        )
          throw new ConflictException(
            "Event cannot make that status transition",
          );
        await c.query(
          "UPDATE tenant.events SET status=$3,outcome=$4,version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
          [p.companyId, id, next, next === "done" ? (b.outcome ?? null) : null],
        );
        const fresh = await this.row(c, p, id, false, office);
        await this.event(c, p, fresh, "event." + next, old);
        return eventDto(fresh);
      },
    );
  }
}
