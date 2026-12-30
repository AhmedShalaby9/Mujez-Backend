import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { r2Storage } from "../../../infrastructure/storage/r2.storage.js";
import { requireCrmSlot } from "../../../common/auth/crm-quota.js";
import { normalizePhone } from "../leads/sales.service.js";

export type CardEvent = "view" | "save" | "whatsapp" | "call" | "request";
type Bi = { en: string; ar: string };

/** A card as the public page, the vCard and the in-app scanner see it. */
export type PublicCard = {
  slug: string;
  companyId: string;
  userId: string;
  name: string;
  title: Bi;
  company: Bi;
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  hasPhoto: boolean;
  hasLogo: boolean;
  brokerage: boolean;
};

const ROLE_TITLES: Record<string, Bi> = {
  agent: { en: "Sales consultant", ar: "مستشار مبيعات" },
  team_leader: { en: "Team Leader", ar: "قائد فريق" },
  sales_manager: { en: "Sales Manager", ar: "مدير المبيعات" },
  sales_director: { en: "Sales Director", ar: "مدير إدارة المبيعات" },
  sales_admin: { en: "Sales Admin", ar: "مسؤول المبيعات" },
  company_owner: { en: "Company admin", ar: "مدير الشركة" },
};

/** "Omar Khaled" → "omar-khaled"; names with no Latin letters get "card". */
export function cardSlugBase(name: string) {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return s.length >= 3 ? s : "card";
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Each sales employee's business card: a public page at /c/<slug>, the
 * details they choose to show, and what clients did with it. Requests from
 * the page become leads owned by the card's employee. */
@Injectable()
export class BusinessCardService {
  constructor(private readonly db: DatabaseService) {}

  private allowed(p: Principal) {
    if (!p.companyId || p.workspace || !p.permissions.includes("leads.read"))
      throw new ForbiddenException("Business cards are for sales staff");
  }

  /** The card's address, created on first use and kept afterwards. */
  private async slug(p: Principal) {
    const existing = await this.db.platform(async (c) =>
      (
        await c.query(
          "SELECT slug FROM platform.business_card_links WHERE company_id=$1 AND user_id=$2",
          [p.companyId, p.id],
        )
      ).rows[0]?.slug as string | undefined,
    );
    if (existing) return existing;
    const name = await this.db.tenant(p.companyId!, async (c) =>
      (
        await c.query(
          "SELECT name FROM tenant.users WHERE company_id=$1 AND id=$2 AND deleted_at IS NULL",
          [p.companyId, p.id],
        )
      ).rows[0]?.name as string | undefined,
    );
    if (!name) throw new NotFoundException();
    const base = cardSlugBase(name);
    return this.db.platform(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,80425120))", [
        "card-slug:" + base,
      ]);
      const again = (
        await c.query(
          "SELECT slug FROM platform.business_card_links WHERE company_id=$1 AND user_id=$2",
          [p.companyId, p.id],
        )
      ).rows[0]?.slug as string | undefined;
      if (again) return again;
      const taken = new Set(
        (
          await c.query(
            "SELECT slug FROM platform.business_card_links WHERE slug=$1 OR slug LIKE $1 || '-%'",
            [base],
          )
        ).rows.map((r) => r.slug as string),
      );
      let slug = base === "card" ? "card-2" : base;
      for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
      await c.query(
        "INSERT INTO platform.business_card_links(slug,company_id,user_id) VALUES($1,$2,$3)",
        [slug, p.companyId, p.id],
      );
      return slug;
    });
  }

  private async company(companyId: string) {
    return this.db.platform(async (c) => {
      const r = (
        await c.query(
          "SELECT name,status,company_type,logo_updated_at FROM platform.companies WHERE id=$1",
          [companyId],
        )
      ).rows[0];
      if (!r) throw new NotFoundException();
      const name = (r.name ?? {}) as Partial<Bi>;
      return {
        name: { en: name.en ?? name.ar ?? "", ar: name.ar ?? name.en ?? "" },
        active: ["pending", "trial", "active"].includes(r.status),
        brokerage: r.company_type === "brokerage",
        logoUpdatedAt: r.logo_updated_at
          ? new Date(r.logo_updated_at).toISOString()
          : null,
      };
    });
  }

  /** The employee's own details and choices, read in their company. */
  private async person(c: PoolClient, companyId: string, userId: string) {
    const r = (
      await c.query(
        `SELECT u.name,u.email,u.phone,u.status,r.key AS role,
                (SELECT nullif(btrim(e.job_title),'') FROM tenant.hr_employees e WHERE e.company_id=u.company_id AND e.user_id=u.id ORDER BY (e.status<>'offboarded') DESC,e.updated_at DESC LIMIT 1) AS job_title,
                EXISTS(SELECT 1 FROM tenant.user_avatars a WHERE a.company_id=u.company_id AND a.user_id=u.id) AS has_photo,
                coalesce(b.show_phone,true) AS show_phone,coalesce(b.show_whatsapp,true) AS show_whatsapp,coalesce(b.show_email,true) AS show_email
         FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id
         LEFT JOIN tenant.business_cards b ON b.company_id=u.company_id AND b.user_id=u.id
         WHERE u.company_id=$1 AND u.id=$2 AND u.deleted_at IS NULL`,
        [companyId, userId],
      )
    ).rows[0];
    if (!r) throw new NotFoundException();
    const job = r.job_title as string | null;
    return {
      name: r.name as string,
      email: r.email as string,
      phone: (r.phone as string | null) || null,
      active: r.status === "active",
      title: job
        ? { en: job, ar: job }
        : (ROLE_TITLES[r.role as string] ?? ROLE_TITLES.agent!),
      hasPhoto: r.has_photo === true,
      show: {
        phone: r.show_phone === true,
        whatsapp: r.show_whatsapp === true,
        email: r.show_email === true,
      },
    };
  }

  /** My card: address, details, what shows, and this month's activity. */
  async mine(p: Principal) {
    this.allowed(p);
    const slug = await this.slug(p);
    const company = await this.company(p.companyId!);
    return this.db.tenant(p.companyId!, async (c) => {
      const me = await this.person(c, p.companyId!, p.id);
      const s = (
        await c.query(
          `SELECT count(*) FILTER (WHERE kind='view')::int AS views,count(*) FILTER (WHERE kind='save')::int AS saves,
                  count(*) FILTER (WHERE kind='whatsapp')::int AS whatsapp,count(*) FILTER (WHERE kind='call')::int AS calls,
                  count(*) FILTER (WHERE kind='request')::int AS requests
           FROM tenant.business_card_events WHERE company_id=$1 AND user_id=$2
             AND created_at>=date_trunc('month',now() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo'`,
          [p.companyId, p.id],
        )
      ).rows[0];
      const leads = (
        await c.query(
          `SELECT count(*)::int AS n FROM tenant.leads WHERE company_id=$1 AND owner_user_id=$2 AND source='business_card'
             AND created_at>=date_trunc('month',now() AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'Africa/Cairo'`,
          [p.companyId, p.id],
        )
      ).rows[0].n as number;
      return {
        slug,
        path: "/c/" + slug,
        name: me.name,
        title: me.title,
        company: company.name,
        companyLogoUpdatedAt: company.logoUpdatedAt,
        phone: me.phone,
        email: me.email,
        hasPhoto: me.hasPhoto,
        show: me.show,
        month: { ...s, leads },
      };
    });
  }

  async choose(
    p: Principal,
    b: { showPhone?: boolean; showWhatsapp?: boolean; showEmail?: boolean },
  ) {
    this.allowed(p);
    await this.db.tenant(p.companyId!, async (c) => {
      await c.query(
        `INSERT INTO tenant.business_cards(company_id,user_id,show_phone,show_whatsapp,show_email) VALUES($1,$2,coalesce($3,true),coalesce($4,true),coalesce($5,true))
         ON CONFLICT(company_id,user_id) DO UPDATE SET show_phone=coalesce($3,tenant.business_cards.show_phone),show_whatsapp=coalesce($4,tenant.business_cards.show_whatsapp),show_email=coalesce($5,tenant.business_cards.show_email),updated_at=now()`,
        [p.companyId, p.id, b.showPhone ?? null, b.showWhatsapp ?? null, b.showEmail ?? null],
      );
    });
    return this.mine(p);
  }

  /** A card by its address, with only what its owner chose to show. Gone
   * when the person or company is no longer active. */
  async card(slug: string): Promise<PublicCard> {
    if (!SLUG.test(slug) || slug.length > 60) throw new NotFoundException();
    const link = await this.db.platform(async (c) =>
      (
        await c.query(
          "SELECT company_id,user_id FROM platform.business_card_links WHERE slug=$1",
          [slug],
        )
      ).rows[0],
    );
    if (!link) throw new NotFoundException();
    const company = await this.company(link.company_id);
    if (!company.active) throw new NotFoundException();
    const me = await this.db.tenant(link.company_id, (c) =>
      this.person(c, link.company_id, link.user_id),
    );
    if (!me.active) throw new NotFoundException();
    return {
      slug,
      companyId: link.company_id,
      userId: link.user_id,
      name: me.name,
      title: me.title,
      company: company.name,
      phone: me.show.phone ? me.phone : null,
      whatsapp: me.show.whatsapp ? me.phone : null,
      email: me.show.email ? me.email : null,
      hasPhoto: me.hasPhoto,
      hasLogo: !!company.logoUpdatedAt,
      brokerage: company.brokerage,
    };
  }

  async record(card: PublicCard, kind: CardEvent, leadId: string | null = null) {
    await this.db.tenant(card.companyId, (c) =>
      c.query(
        "INSERT INTO tenant.business_card_events(company_id,user_id,kind,lead_id) VALUES($1,$2,$3,$4)",
        [card.companyId, card.userId, kind, leadId],
      ),
    );
  }

  async photo(card: PublicCard) {
    return this.db.tenant(card.companyId, async (c) => {
      const r = (
        await c.query(
          "SELECT mime_type,storage_key,content FROM tenant.user_avatars WHERE company_id=$1 AND user_id=$2",
          [card.companyId, card.userId],
        )
      ).rows[0];
      const bytes = r?.storage_key
        ? await r2Storage.get(r.storage_key)
        : r?.content && Buffer.from(r.content);
      if (!bytes) throw new NotFoundException();
      return { mime: r.mime_type as string, bytes };
    });
  }

  async logo(companyId: string) {
    const r = await this.db.platform(async (c) =>
      (
        await c.query(
          "SELECT logo_mime,logo_key,logo_content FROM platform.companies WHERE id=$1 AND logo_mime IS NOT NULL",
          [companyId],
        )
      ).rows[0],
    );
    const bytes = r?.logo_key
      ? await r2Storage.get(r.logo_key)
      : r?.logo_content && Buffer.from(r.logo_content);
    if (!bytes) throw new NotFoundException();
    return { mime: r.logo_mime as string, bytes };
  }

  /** "Request a call" on the card page: a new lead owned by the card's
   * employee, or a note on their existing lead with the same phone. */
  async request(card: PublicCard, b: { name: string; phone: string; interest: string }) {
    const name = b.name.trim().slice(0, 120);
    const interest = b.interest.trim().slice(0, 500);
    if (name.length < 2) throw new BadRequestException("Enter your name");
    let phone: string;
    try {
      phone = normalizePhone(b.phone);
    } catch {
      throw new BadRequestException("Enter a valid mobile number");
    }
    const leadId = await this.db.tenant(card.companyId, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,80425115))", [
        "sales:" + card.companyId,
      ]);
      const existing = (
        await c.query(
          "SELECT id FROM tenant.leads WHERE company_id=$1 AND phone=$2 AND archived_at IS NULL ORDER BY created_at LIMIT 1",
          [card.companyId, phone],
        )
      ).rows[0]?.id as string | undefined;
      const note = `Call request from business card · ${name}${interest ? " · " + interest : ""}`;
      if (existing) {
        await c.query(
          "INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,details) VALUES($1,$2,NULL,'lead.note_added',$3)",
          [card.companyId, existing, { note, kind: "note", outcome: null, source: "business_card" }],
        );
        return existing;
      }
      await requireCrmSlot(c, card.companyId, "leads");
      const ref = "L-" + randomBytes(6).toString("hex").toUpperCase();
      const l = (
        await c.query(
          `INSERT INTO tenant.leads(company_id,public_id,name,phone,segment,want,budget_minor,source,owner_user_id,campaign_id,routing_rule_id,assigned_at,email,brokerage_status,project_id)
           VALUES($1,$2,$3,$4,NULL,$5,NULL,'business_card',$6,NULL,NULL,now(),NULL,$7,NULL) RETURNING id`,
          [
            card.companyId,
            ref,
            { en: name, ar: name },
            phone,
            { en: interest || "Call request from business card", ar: interest || "طلب مكالمة من كارت العمل" },
            card.userId,
            card.brokerage ? "new_lead" : null,
          ],
        )
      ).rows[0];
      await c.query(
        "INSERT INTO tenant.lead_activities(company_id,lead_id,actor_id,kind,details) VALUES($1,$2,NULL,'lead.created',$3)",
        [card.companyId, l.id, { source: "business_card" }],
      );
      await recordTenantEvent(c, {
        companyId: card.companyId,
        actorId: null,
        action: "lead.created",
        resourceType: "lead",
        resourceId: l.id,
        after: { source: "business_card", ownerId: card.userId },
        payload: { leadId: l.id, kind: "lead.created" },
      });
      return l.id as string;
    });
    await this.record(card, "request", leadId);
    return leadId;
  }
}
