import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import {
  financeReader,
  readsThroughFinance,
} from "../../../common/auth/finance-reader.js";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { SalesService } from "../leads/sales.service.js";
import {
  companyFinanceEnabled,
  postCommissionObligation,
} from "../brokerage-deals/brokerage-developer-claim.js";
import type {
  DealCommissionInput,
  DealCommissionQuery,
} from "./deal-commissions.dto.js";

const isAdmin = (p: Principal) => p.pool === "company_admin" && !p.workspace;
/** Only the deal's own owner structure can delegate commission entry: the
 * company owner, or a Sales Admin (no finance/HR access otherwise). */
const canManage = (p: Principal) =>
  isAdmin(p) || p.role === "sales_admin" || !!p.roles?.includes("sales_admin");

@Injectable()
export class DealCommissionsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}
  private async access(p: Principal, write = false) {
    if ((p.company?.type ?? p.workspace?.company.type) !== "brokerage")
      throw new ForbiddenException("Brokerage only");
    // Finance staff read every commission (Finance pays them) but never change them.
    if (!write && readsThroughFinance(p))
      return this.sales.access(p, "finance.read");
    await this.sales.access(p, write ? "leads.manage" : "leads.read");
  }
  async options(p: Principal) {
    await this.access(p);
    const manage = canManage(p);
    if (!manage) return { deals: [], people: [], canManage: false };
    return this.db.tenant(p.companyId!, async (c) => ({
      deals: (
        await c.query(
          `SELECT id,client_name AS "clientName",unit_value_minor::text AS "unitValueMinor" FROM tenant.brokerage_deals WHERE company_id=$1 AND status='contracted' AND approval_status='approved' ORDER BY created_at DESC LIMIT 200`,
          [p.companyId],
        )
      ).rows,
      people: (
        await c.query(
          `SELECT u.id,u.name FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id WHERE u.company_id=$1 AND u.status='active' AND u.deleted_at IS NULL AND 'leads.read'=ANY(r.permissions) ORDER BY u.name`,
          [p.companyId],
        )
      ).rows,
      canManage: true,
    }));
  }
  async list(p: Principal, q: DealCommissionQuery) {
    await this.access(p);
    const manage = canManage(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const args: any[] = [p.companyId];
      const where = ["e.company_id=$1"];
      // People only see their own; managers and Finance see everyone's.
      if (!manage && !financeReader(p)) {
        args.push(p.id);
        where.push(`e.user_id=$${args.length}`);
      } else if (q.userId) {
        args.push(q.userId);
        where.push(`e.user_id=$${args.length}`);
      }
      if (q.dealId) {
        args.push(q.dealId);
        where.push(`e.deal_id=$${args.length}`);
      }
      const clause = where.join(" AND ");
      const rows = (
        await c.query(
          `SELECT e.id,e.deal_id AS "dealId",e.user_id AS "userId",u.name AS "userName",e.amount_minor::text AS "amountMinor",e.note,e.created_at AS "createdAt",d.client_name AS "clientName",d.unit_value_minor::text AS "unitValueMinor",(e.obligation_id IS NOT NULL) AS posted,e.finance_note AS "financeNote",e.reversed_at AS "reversedAt" FROM tenant.deal_commission_entries e JOIN tenant.users u ON u.company_id=e.company_id AND u.id=e.user_id JOIN tenant.brokerage_deals d ON d.company_id=e.company_id AND d.id=e.deal_id WHERE ${clause} ORDER BY e.created_at DESC,e.id LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
          [...args, q.limit, (q.page - 1) * q.limit],
        )
      ).rows;
      const total = Number(
        (
          await c.query(
            `SELECT count(*) FROM tenant.deal_commission_entries e WHERE ${clause}`,
            args,
          )
        ).rows[0].count,
      );
      return {
        items: rows,
        total,
        page: q.page,
        limit: q.limit,
        canManage: manage,
      };
    });
  }
  async create(p: Principal, b: DealCommissionInput) {
    await this.access(p, true);
    if (!canManage(p)) throw new ForbiddenException("Sales admin only");
    const financeEnabled = await companyFinanceEnabled(this.db, p.companyId!);
    return this.db.tenant(p.companyId!, async (c) => {
      const deal = (
        await c.query(
          "SELECT id,status,approval_status FROM tenant.brokerage_deals WHERE company_id=$1 AND id=$2",
          [p.companyId, b.dealId],
        )
      ).rows[0];
      if (!deal) throw new BadRequestException("Choose a company deal");
      // Commission is earned on a signed contract the company approved.
      if (deal.status !== "contracted" || deal.approval_status !== "approved")
        throw new BadRequestException({
          code: "deal_not_contracted",
          message: "Commission can only be recorded on an approved contract",
        });
      const seen = new Set<string>();
      const ids: string[] = [];
      for (const e of b.entries) {
        if (seen.has(e.userId))
          throw new BadRequestException("Each person can only appear once");
        seen.add(e.userId);
        const user = (
          await c.query(
            "SELECT 1 FROM tenant.users WHERE company_id=$1 AND id=$2 AND status='active' AND deleted_at IS NULL",
            [p.companyId, e.userId],
          )
        ).rows[0];
        if (!user)
          throw new BadRequestException("Choose an active company user");
        const posted = await postCommissionObligation(
          this.db,
          c,
          p,
          e.userId,
          e.amountMinor,
          financeEnabled,
        );
        const row = (
          await c.query(
            "INSERT INTO tenant.deal_commission_entries(company_id,deal_id,user_id,amount_minor,note,obligation_id,created_by,finance_note) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
            [
              p.companyId,
              b.dealId,
              e.userId,
              e.amountMinor,
              e.note ?? "",
              posted.obligationId ?? null,
              p.id,
              posted.note ?? null,
            ],
          )
        ).rows[0];
        ids.push(row.id);
      }
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "deal_commission.created",
        resourceType: "brokerage_deal",
        resourceId: b.dealId,
        payload: { entries: ids.length },
      });
      return { ids };
    });
  }
}
