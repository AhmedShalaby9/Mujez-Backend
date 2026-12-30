import { canSee, visibleUsers } from "../../../common/auth/visibility.js";
import {
  financeReader,
  readAs,
  readsThroughFinance,
} from "../../../common/auth/finance-reader.js";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordTenantEvent } from "../../../infrastructure/outbox/domain-events.js";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { r2Storage } from "../../../infrastructure/storage/r2.storage.js";
import {
  SalesService,
  normalizePhone,
  ownWhere,
} from "../leads/sales.service.js";
import {
  bookDeveloperClaim,
  reverseDealFinance,
  companyFinanceEnabled,
} from "./brokerage-developer-claim.js";
import { syncLeadWithDeals } from "./brokerage-lead-status.js";
import type {
  BrokerageProjectInput,
  DealDecision,
  DealDocumentInput,
  DealInput,
  DealListQuery,
  DealUpdate,
  DeveloperInput,
  DeveloperUpdate,
  DeveloperArchive,
} from "./brokerage-deals.dto.js";
import { UNIT_TYPES, FINISHING_TYPES } from "../leads/leads.dto.js";
import { reachOwnerWhere } from "../../../common/auth/team-filter.js";

/** Pipeline statuses that mean the contact was lost: no deal from these. */
const LOST_PIPELINE = [
  "low_budget",
  "non_potential",
  "closed_outside",
  "wrong_number",
];
/** Cold calls a deal can start from: on the Pipeline, not a lead yet, not lost. */
const DEALABLE_COLD = `cc.pipeline_status IS NOT NULL AND cc.lead_id IS NULL AND cc.pipeline_status <> ALL('{${LOST_PIPELINE.join(",")}}'::text[])`;

const isAdmin = (p: Principal) => p.pool === "company_admin" && !p.workspace;
/** Deal approval: the owner, or a Sales Admin (company_user, no finance/HR,
 * cannot touch roles or targets, but can approve/reject deals). */
const canApprove = (p: Principal) =>
  isAdmin(p) || p.role === "sales_admin" || !!p.roles?.includes("sales_admin");
const name = (v: any) => (typeof v === "string" ? v : (v?.en ?? v?.ar ?? ""));
const validDate = (v: unknown) =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(v));
/** Moving a deal to contracted needs the signed contract among its files. */
const contractRequired = () =>
  new BadRequestException("A contract document is required");
const hasContract = (docs: { kind: string }[] | undefined) =>
  !!docs?.some((d) => d.kind === "contract");
const requiredDetails = [
  "developerSalesperson",
  "developerSalespersonMobile",
  "area",
  "finishing",
  "deliveryYears",
  "paymentPlanYears",
  "downPaymentPercent",
  "expectedContractDate",
  "reservationPrice",
  "reservationDate",
];
const mimeTypes = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/png",
  "image/jpeg",
];
function validateDeal(b: DealInput) {
  if (!b.clientName || b.clientName.trim().length < 2)
    throw new BadRequestException("Client name is required");
  if (b.sellingType === "resale" && b.status === "eoi")
    throw new BadRequestException("EOI is unavailable for resale");
  if (!b.details || typeof b.details !== "object" || Array.isArray(b.details))
    throw new BadRequestException("Deal details are required");
  for (const key of requiredDetails)
    if (
      b.details[key] === null ||
      b.details[key] === undefined ||
      String(b.details[key]).trim() === ""
    )
      throw new BadRequestException(`${key} is required`);
  if (
    b.sellingType === "resale" &&
    !String(b.details["sellerOwner"] ?? "").trim()
  )
    throw new BadRequestException("Seller / owner is required");
  for (const key of ["expectedContractDate", "reservationDate"])
    if (!validDate(b.details[key]))
      throw new BadRequestException(`${key} must be a date`);
  if (b.details["tenPercentDate"] && !validDate(b.details["tenPercentDate"]))
    throw new BadRequestException("10% date must be a date");
  for (const key of ["area", "paymentPlanYears", "reservationPrice"]) {
    const value = Number(b.details[key]);
    if (!Number.isFinite(value) || value <= 0)
      throw new BadRequestException(`${key} must be positive`);
  }
  // 0 years means the unit is ready to move into.
  const delivery = Number(b.details["deliveryYears"]);
  if (!Number.isFinite(delivery) || delivery < 0)
    throw new BadRequestException("deliveryYears must be 0 or more");
  const dp = Number(b.details["downPaymentPercent"]);
  if (!Number.isFinite(dp) || dp < 0 || dp > 100)
    throw new BadRequestException("Down payment must be 0–100%");
  if (String(b.details["developerSalespersonMobile"]).length > 30)
    throw new BadRequestException("Salesperson mobile is too long");
  if (!FINISHING_TYPES.includes(String(b.details["finishing"])))
    throw new BadRequestException("finishing is not a recognized option");
  if (
    b.details["unitType"] !== undefined &&
    b.details["unitType"] !== null &&
    String(b.details["unitType"]).trim() !== "" &&
    !UNIT_TYPES.includes(String(b.details["unitType"]))
  )
    throw new BadRequestException("unitType is not a recognized unit type");
  if (JSON.stringify(b.details).length > 16000)
    throw new BadRequestException("Deal details are too large");
}
function fileData(d: DealDocumentInput) {
  if (
    !["eoi", "reservation", "contract", "id_copy", "other"].includes(d.kind) ||
    !mimeTypes.includes(d.mimeType) ||
    !d.fileName ||
    d.fileName.length > 180 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(d.data)
  )
    throw new BadRequestException("Invalid deal document");
  const content = Buffer.from(d.data, "base64");
  if (content.length < 1 || content.length > 5242880)
    throw new BadRequestException("Document must be 1 byte to 5 MB");
  const signatures: Record<string, boolean> = {
    "application/pdf":
      content.subarray(0, 5).toString() === "%PDF-" &&
      /\.pdf$/i.test(d.fileName),
    "image/png":
      content
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      /\.png$/i.test(d.fileName),
    "image/jpeg":
      content[0] === 255 &&
      content[1] === 216 &&
      content[2] === 255 &&
      /\.jpe?g$/i.test(d.fileName),
    "application/msword":
      content
        .subarray(0, 8)
        .equals(Buffer.from([208, 207, 17, 224, 161, 177, 26, 225])) &&
      /\.doc$/i.test(d.fileName),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      content.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4])) &&
      /\.docx$/i.test(d.fileName),
  };
  if (!signatures[d.mimeType])
    throw new BadRequestException("File content does not match its type");
  return content;
}
function dto(r: any) {
  return {
    id: r.id,
    leadId: r.lead_id,
    lead: name(r.lead_name),
    agentId: r.agent_id,
    agent: r.agent_name,
    clientName: r.client_name,
    clientPhone: r.client_phone,
    sellingType: r.selling_type,
    status: r.status,
    approvalStatus: r.approval_status,
    rejectionReason: r.rejection_reason,
    developerId: r.developer_id,
    developer: r.developer_name,
    projectId: r.project_id,
    project: name(r.project_name),
    unitValueMinor: String(r.unit_value_minor),
    /** The developer's commission in basis points; approvers only (see out()). */
    developerCommissionBps: r.developer_commission_bps ?? null,
    developerClaimObligationId: r.developer_claim_obligation_id,
    /** Why finance did not book this deal (see FinanceNote), else null. */
    financeNote: r.finance_note ?? null,
    financeReversedAt: r.finance_reversed_at ?? null,
    details: r.details,
    version: r.version,
    approvedVersion: r.approved_version,
    createdBy: r.created_by,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    contractedAt: r.contracted_at,
    contractModifiedAt: r.contract_modified_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
/** A deal as its viewer may see it: the developer's commission is for approvers. */
function out(p: Principal, r: any) {
  const d = dto(r);
  return canApprove(p) || financeReader(p)
    ? d
    : { ...d, developerCommissionBps: undefined };
}
/** Approving a contract needs the developer's commission, so Finance can book it. */
const commissionRequired = () =>
  new BadRequestException(
    "Enter the developer commission percentage to approve this contract",
  );
/** Creation date windows, by Cairo calendar day. */
const DAY = "(d.created_at AT TIME ZONE 'Africa/Cairo')::date";
const TODAY = "(now() AT TIME ZONE 'Africa/Cairo')::date";
const PERIOD = {
  month: `${DAY}>=date_trunc('month',${TODAY})::date`,
  year: `${DAY}>=date_trunc('year',${TODAY})::date`,
  last_year: `${DAY}>=(date_trunc('year',${TODAY})-interval '1 year')::date AND ${DAY}<date_trunc('year',${TODAY})::date`,
};
const SELECT = `SELECT d.*,d.unit_value_minor::text AS unit_value_minor,l.name AS lead_name,l.owner_user_id AS lead_owner_id,a.name AS agent_name,a.team_id AS agent_team_id,dev.name AS developer_name,pj.name AS project_name FROM tenant.brokerage_deals d JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id JOIN tenant.users a ON a.company_id=d.company_id AND a.id=d.agent_id JOIN tenant.brokerage_developers dev ON dev.company_id=d.company_id AND dev.id=d.developer_id JOIN tenant.projects pj ON pj.company_id=d.company_id AND pj.id=d.project_id`;

@Injectable()
export class BrokerageDealsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}
  private async access(p: Principal, write = false) {
    if ((p.company?.type ?? p.workspace?.company.type) !== "brokerage")
      throw new ForbiddenException("Brokerage only");
    // Finance staff read deals (Finance books from them) but never change them.
    if (!write && readsThroughFinance(p))
      return this.sales.access(p, "finance.read");
    await this.sales.access(p, write ? "leads.manage" : "leads.read");
  }
  private owner(p: Principal) {
    if (!isAdmin(p) || p.role !== "company_owner")
      throw new ForbiddenException("Company owner only");
  }
  private async row(c: PoolClient, p: Principal, id: string, lock = false) {
    const rows = (
      await c.query(
        SELECT +
          ` WHERE d.company_id=$1 AND d.id=$2${lock ? " FOR UPDATE OF d" : ""}`,
        [p.companyId, id],
      )
    ).rows;
    const r = rows[0];
    if (!r || !canSee(p, r.agent_id))
      throw new NotFoundException("Deal not found");
    return r;
  }
  /** A deal started from a cold call: turns the cold call into a lead,
   * quietly (no notification, no routing), inside the deal's transaction, so
   * a deal that fails to save leaves the cold call as it was. The lead keeps
   * the cold call's owner and Pipeline status, and is marked `was_cold_call`.
   * When the owner can already see an active lead with this phone, the deal
   * goes on that lead instead of a second one. Sets `b.leadId`. */
  private async leadFromColdCall(c: PoolClient, p: Principal, b: DealInput) {
    if (!b.coldCallId) return;
    if (b.leadId)
      throw new BadRequestException("Choose a lead or a cold call, not both");
    const cc = (
      await c.query(
        `SELECT cc.* FROM tenant.cold_calls cc WHERE cc.company_id=$1 AND cc.id=$2 FOR UPDATE`,
        [p.companyId, b.coldCallId],
      )
    ).rows[0];
    if (!cc)
      throw new BadRequestException("Choose a cold call on the Pipeline");
    if (!cc.owner_user_id || !canSee(p, cc.owner_user_id))
      throw new ForbiddenException(
        p.scope === "own"
          ? "Choose your own cold call"
          : "Choose a cold call in your team",
      );
    if (
      !cc.pipeline_status ||
      cc.lead_id ||
      LOST_PIPELINE.includes(cc.pipeline_status)
    )
      throw new BadRequestException("Choose a cold call on the Pipeline");
    const phone = normalizePhone(cc.phone);
    const existing = (
      await c.query(
        "SELECT id,owner_user_id FROM tenant.leads WHERE company_id=$1 AND phone=$2 AND archived_at IS NULL ORDER BY created_at,id LIMIT 1",
        [p.companyId, phone],
      )
    ).rows[0];
    let leadId: string;
    if (existing && canSee(p, existing.owner_user_id)) leadId = existing.id;
    else {
      const lead = await this.sales.createWithin(c, p, {
        requestId: randomUUID(),
        name: cc.name,
        phone: cc.phone,
        source: "phone",
        want: "",
        ownerId: cc.owner_user_id,
        projectId: null,
      } as any);
      leadId = lead.id;
      await c.query(
        "UPDATE tenant.leads SET was_cold_call=true,from_cold_call_id=$3,converted_from_cold_call_at=now(),brokerage_status=$4 WHERE company_id=$1 AND id=$2",
        [p.companyId, leadId, cc.id, cc.pipeline_status],
      );
      // Silent: nobody is told about the new lead.
      await c.query(
        "DELETE FROM tenant.notifications WHERE company_id=$1 AND event_id IN (SELECT id FROM tenant.outbox_events WHERE company_id=$1 AND aggregate_type='lead' AND aggregate_id=$2)",
        [p.companyId, leadId],
      );
    }
    await c.query(
      "UPDATE tenant.cold_calls SET lead_id=$3,pipeline_status=NULL,converted_at=now(),follow_up_at=NULL,updated_at=now(),version=version+1 WHERE company_id=$1 AND id=$2",
      [p.companyId, cc.id, leadId],
    );
    // Its tasks follow it to the lead.
    await c.query(
      "UPDATE tenant.tasks SET lead_id=$3,cold_call_id=NULL,version=version+1,updated_at=now() WHERE company_id=$1 AND cold_call_id=$2",
      [p.companyId, cc.id, leadId],
    );
    await c.query(
      "INSERT INTO tenant.cold_call_activities(company_id,cold_call_id,actor_id,kind,notes,details) VALUES($1,$2,$3,'converted','',$4)",
      [
        p.companyId,
        cc.id,
        p.id,
        {
          leadId,
          reason: "deal",
          pipelineStatus: cc.pipeline_status,
          existingLead: leadId === existing?.id,
        },
      ],
    );
    b.leadId = leadId;
    delete b.coldCallId;
  }
  private async validateLinks(c: PoolClient, p: Principal, b: DealInput) {
    const lead = (
      await c.query(
        "SELECT owner_user_id,archived_at FROM tenant.leads WHERE company_id=$1 AND id=$2",
        [p.companyId, b.leadId],
      )
    ).rows[0];
    if (!lead || lead.archived_at)
      throw new BadRequestException("Choose an active lead");
    const agentId = p.scope === "own" ? p.id : b.agentId;
    if (p.scope === "own" && b.agentId && b.agentId !== p.id)
      throw new ForbiddenException();
    if (!agentId) throw new BadRequestException("Choose an agent");
    const agent = (
      await c.query(
        "SELECT u.team_id FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id WHERE u.company_id=$1 AND u.id=$2 AND u.status='active' AND u.deleted_at IS NULL AND 'leads.read'=ANY(r.permissions)",
        [p.companyId, agentId],
      )
    ).rows[0];
    if (!agent) throw new BadRequestException("Choose an active company agent");
    if (!canSee(p, agentId))
      throw new ForbiddenException("Choose an agent from your team");
    if (!canSee(p, lead.owner_user_id))
      throw new ForbiddenException(
        p.scope === "own"
          ? "Choose your own lead"
          : "Choose a lead in your team",
      );
    const project = (
      await c.query(
        "SELECT brokerage_developer_id FROM tenant.projects WHERE company_id=$1 AND id=$2 AND archived_at IS NULL",
        [p.companyId, b.projectId],
      )
    ).rows[0];
    if (!project || project.brokerage_developer_id !== b.developerId)
      throw new BadRequestException(
        "Project must belong to the selected developer",
      );
    return agentId;
  }
  private async insertDocs(
    c: PoolClient,
    p: Principal,
    id: string,
    docs: DealDocumentInput[],
  ) {
    if (docs.length > 10)
      throw new BadRequestException("Up to 10 documents per submission");
    const files = docs.map((d) => ({ d, content: fileData(d) }));
    const added = files.reduce((n, f) => n + f.content.length, 0);
    if (added > 10485760)
      throw new BadRequestException(
        "Documents exceed the 10 MB submission limit",
      );
    const policy = (
      await c.query(
        "SELECT storage_limit FROM platform.inventory_policy WHERE company_id=$1",
        [p.companyId],
      )
    ).rows[0];
    if (policy?.storage_limit !== null && policy?.storage_limit !== undefined) {
      const used = (
        await c.query(
          `SELECT (coalesce((SELECT sum(size_bytes) FROM tenant.documents WHERE company_id=$1),0)+coalesce((SELECT sum(size_bytes) FROM tenant.hr_documents WHERE company_id=$1),0)+coalesce((SELECT sum(size_bytes) FROM tenant.leave_attachments WHERE company_id=$1),0)+coalesce((SELECT sum(coalesce(size_bytes,octet_length(content))) FROM tenant.brokerage_deal_documents WHERE company_id=$1),0))::text AS n`,
          [p.companyId],
        )
      ).rows[0].n;
      if (
        BigInt(used) + BigInt(added) >
        BigInt(policy.storage_limit) * 1073741824n
      )
        throw new ConflictException("Company storage limit reached");
    }
    for (const { d, content } of files) {
      const documentId = randomUUID();
      const storageKey = r2Storage.enabled
        ? `companies/${p.companyId}/brokerage-deal-documents/${documentId}`
        : null;
      if (storageKey) await r2Storage.put(storageKey, content, d.mimeType);
      await c.query(
        "INSERT INTO tenant.brokerage_deal_documents(id,company_id,deal_id,kind,file_name,mime_type,content,storage_key,size_bytes,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          documentId,
          p.companyId,
          id,
          d.kind,
          d.fileName,
          d.mimeType,
          storageKey ? null : content,
          storageKey,
          content.length,
          p.id,
        ],
      );
    }
  }
  private async event(c: PoolClient, p: Principal, r: any, action: string) {
    await c.query(
      "INSERT INTO tenant.brokerage_deal_events(company_id,deal_id,actor_id,action,version,snapshot) VALUES($1,$2,$3,$4,$5,$6)",
      [p.companyId, r.id, p.id, action, r.version, JSON.stringify(dto(r))],
    );
    await recordTenantEvent(c, {
      companyId: p.companyId!,
      actorId: p.id,
      action: `brokerage.deal.${action}`,
      resourceType: "brokerage_deal",
      resourceId: r.id,
      after: {
        status: r.status,
        approvalStatus: r.approval_status,
        version: r.version,
      },
      payload: {
        status: r.status,
        approvalStatus: r.approval_status,
        version: r.version,
      },
    });
  }
  /** A signed, approved contract posts the developer's claim. */
  private async claim(
    c: PoolClient,
    p: Principal,
    r: any,
    financeEnabled: boolean,
  ) {
    if (r.approval_status === "approved" && r.status === "contracted") {
      const result = await bookDeveloperClaim(
        this.db,
        c,
        p,
        {
          id: r.id,
          developerId: r.developer_id,
          unitValueMinor: r.unit_value_minor,
          developerClaimObligationId: r.developer_claim_obligation_id,
          commissionBps: r.developer_commission_bps,
        },
        financeEnabled,
      );
      if (result.note !== undefined)
        await c.query(
          "UPDATE tenant.brokerage_deals SET finance_note=$3 WHERE company_id=$1 AND id=$2",
          [p.companyId, r.id, result.note],
        );
    }
  }
  async options(p: Principal) {
    await this.access(p);
    p = readAs(p);
    return this.db.tenant(p.companyId!, async (c) => ({
      leads: [
        ...(await this.pipelineColdCalls(c, p)),
        ...(
          await c.query(
            `SELECT id,name,phone,owner_user_id AS "ownerId" FROM tenant.leads WHERE company_id=$1 AND archived_at IS NULL AND ($2::uuid[] IS NULL OR owner_user_id=ANY($2::uuid[])) ORDER BY created_at DESC LIMIT 50`,
            [p.companyId, visibleUsers(p)],
          )
        ).rows.map((x) => ({ ...x, name: name(x.name), kind: "lead" })),
      ],
      agents: (
        await c.query(
          `SELECT u.id,u.name FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id WHERE u.company_id=$1 AND u.status='active' AND u.deleted_at IS NULL AND 'leads.read'=ANY(r.permissions) AND ($2::uuid[] IS NULL OR u.id=ANY($2::uuid[])) ORDER BY u.name`,
          // Own scope keeps the names; the dashboard fixes their agent.
          [p.companyId, p.scope === "team" ? visibleUsers(p) : null],
        )
      ).rows,
      developers: await this.dealDevelopers(c, p),
      projects: (
        await c.query(
          "SELECT id,code,name,brokerage_developer_id AS \"developerId\" FROM tenant.projects WHERE company_id=$1 AND archived_at IS NULL AND brokerage_developer_id IS NOT NULL ORDER BY name->>'en'",
          [p.companyId],
        )
      ).rows.map((x) => ({ ...x, name: name(x.name) })),
      unitTypes: UNIT_TYPES,
      finishingTypes: FINISHING_TYPES,
      canApprove: canApprove(p),
      canManageInventory: isAdmin(p) && p.role === "company_owner",
    }));
  }
  async leads(p: Principal, search?: string) {
    await this.access(p);
    if (search && search.length > 100)
      throw new BadRequestException("Search is too long");
    return this.db.tenant(p.companyId!, async (c) => {
      const args: any[] = [p.companyId];
      const where = ["l.company_id=$1", "l.archived_at IS NULL"];
      const own = ownWhere(p, args, "l.owner_user_id");
      if (own) where.push(own);
      if (search?.trim()) {
        args.push(`%${search.trim().replace(/[%_]/g, "\\$&")}%`);
        where.push(
          `(l.name->>'en' ILIKE $${args.length} OR l.name->>'ar' ILIKE $${args.length} OR l.phone ILIKE $${args.length} OR l.public_id ILIKE $${args.length})`,
        );
      }
      return [
        ...(await this.pipelineColdCalls(c, p, search)),
        ...(
          await c.query(
            `SELECT l.id,l.name,l.phone,l.owner_user_id AS "ownerId" FROM tenant.leads l WHERE ${where.join(" AND ")} ORDER BY l.created_at DESC,l.id LIMIT 50`,
            args,
          )
        ).rows.map((x) => ({ ...x, name: name(x.name), kind: "lead" })),
      ];
    });
  }
  /** The deal client picker's cold calls: on the Pipeline, not lost, owned by
   * someone the user can see. Picking one sends `coldCallId`. */
  private async pipelineColdCalls(
    c: PoolClient,
    p: Principal,
    search?: string,
  ) {
    const args: any[] = [p.companyId];
    const where = [
      "cc.company_id=$1",
      DEALABLE_COLD,
      "cc.owner_user_id IS NOT NULL",
    ];
    const own = ownWhere(p, args, "cc.owner_user_id");
    if (own) where.push(own);
    if (search?.trim()) {
      args.push(`%${search.trim().replace(/[%_]/g, "\\$&")}%`);
      where.push(
        `(cc.name ILIKE $${args.length} OR cc.phone ILIKE $${args.length})`,
      );
    }
    const rows = (
      await c.query(
        `SELECT cc.id,cc.name,cc.phone,cc.owner_user_id AS "ownerId",cc.pipeline_status AS "pipelineStatus" FROM tenant.cold_calls cc WHERE ${where.join(" AND ")} ORDER BY cc.updated_at DESC,cc.id LIMIT 50`,
        args,
      )
    ).rows;
    // The lead saving would put the deal on (see leadFromColdCall): the
    // oldest active lead with the same phone, when the user can see it.
    const phone = (v: string) => {
      try {
        return normalizePhone(v);
      } catch {
        return null;
      }
    };
    const phones = [
      ...new Set(rows.map((x) => phone(x.phone)).filter(Boolean)),
    ];
    const first = new Map<string, any>();
    if (phones.length)
      for (const l of (
        await c.query(
          "SELECT id,name,phone,owner_user_id FROM tenant.leads WHERE company_id=$1 AND phone=ANY($2::text[]) AND archived_at IS NULL ORDER BY created_at,id",
          [p.companyId, phones],
        )
      ).rows)
        if (!first.has(l.phone)) first.set(l.phone, l);
    return rows.map((x) => {
      const l = first.get(phone(x.phone) ?? "");
      return {
        ...x,
        kind: "cold_call",
        /** Saving a deal from this cold call goes on this lead, else null. */
        existingLead:
          l && canSee(p, l.owner_user_id)
            ? { id: l.id, name: name(l.name) }
            : null,
      };
    });
  }
  /** Deal form developers. Approvers also get the commission to prefill:
   * the developer's active percentage agreement in Finance, else the rate
   * last used on a deal with this developer, else null. */
  private async dealDevelopers(c: PoolClient, p: Principal) {
    const rows = (
      await c.query(
        "SELECT id,name,version FROM tenant.brokerage_developers WHERE company_id=$1 AND archived_at IS NULL ORDER BY name",
        [p.companyId],
      )
    ).rows;
    if (!canApprove(p) || !rows.length) return rows;
    const agreed = new Map<string, number>(
      (
        await c.query(
          `SELECT DISTINCT ON (f.reference_id) f.reference_id AS id,a.rate_bps AS bps FROM tenant.fin_agreements a JOIN tenant.fin_parties f ON f.company_id=a.company_id AND f.id=a.developer_id
           WHERE a.company_id=$1 AND f.kind='developer' AND a.active AND a.mode='percent' AND a.rate_bps>0 ORDER BY f.reference_id`,
          [p.companyId],
        )
      ).rows.map((r) => [r.id, r.bps]),
    );
    const last = new Map<string, number>(
      (
        await c.query(
          `SELECT DISTINCT ON (d.developer_id) d.developer_id AS id,d.developer_commission_bps AS bps FROM tenant.brokerage_deals d
           WHERE d.company_id=$1 AND d.developer_commission_bps IS NOT NULL ORDER BY d.developer_id,d.updated_at DESC`,
          [p.companyId],
        )
      ).rows.map((r) => [r.id, r.bps]),
    );
    return rows.map((x) => ({
      ...x,
      suggestedCommissionBps: agreed.get(x.id) ?? last.get(x.id) ?? null,
      suggestedCommissionSource: agreed.has(x.id)
        ? "agreement"
        : last.has(x.id)
          ? "last_deal"
          : null,
    }));
  }
  async list(p: Principal, q: DealListQuery) {
    await this.access(p);
    p = readAs(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const args: any[] = [p.companyId];
      const where = ["d.company_id=$1"];
      const own = ownWhere(p, args, "d.agent_id");
      if (own) where.push(own);
      if (q.mine) {
        args.push(p.id);
        where.push(`d.agent_id=$${args.length}`);
      }
      if (q.agentId) where.push(reachOwnerWhere(args, [q.agentId], "d.agent_id", p.id));
      if (q.leadId) {
        args.push(q.leadId);
        where.push(`d.lead_id=$${args.length}`);
      }
      if (q.contracts) where.push("d.contracted_at IS NOT NULL");
      if (q.contractedFrom) {
        args.push(q.contractedFrom);
        where.push(
          `d.contracted_at>=($${args.length}::date::timestamp AT TIME ZONE 'Africa/Cairo')`,
        );
      }
      if (q.contractedTo) {
        args.push(q.contractedTo);
        where.push(
          `d.contracted_at<(($${args.length}::date+1)::timestamp AT TIME ZONE 'Africa/Cairo')`,
        );
      }
      if (q.search) {
        args.push(`%${q.search.replace(/[%_]/g, "\\$&")}%`);
        where.push(
          `(d.client_name ILIKE $${args.length} OR d.client_phone ILIKE $${args.length} OR d.details->>'unitNumber' ILIKE $${args.length} OR pj.name->>'en' ILIKE $${args.length} OR pj.name->>'ar' ILIKE $${args.length} OR l.name->>'en' ILIKE $${args.length} OR l.name->>'ar' ILIKE $${args.length})`,
        );
      }
      // Approval is faceted too (see `approvals` below), so keep the
      // conditions before it.
      const preApproval = [...where],
        preApprovalArgs = [...args];
      if (q.approval) {
        args.push(q.approval);
        where.push(`d.approval_status=$${args.length}`);
      }
      // Status and period are faceted: each one's counts ignore its own filter.
      const statuses = q.statuses
        ? q.statuses.split(",")
        : q.status
          ? [q.status]
          : [];
      const statusSql = (list: any[]) => {
        list.push(statuses);
        return `d.status=ANY($${list.length}::text[])`;
      };
      const period = q.period ? PERIOD[q.period as keyof typeof PERIOD] : null;
      const base = [...where],
        baseArgs = [...args];
      if (statuses.length) where.push(statusSql(args));
      if (period) where.push(period);
      const condition = where.join(" AND ");
      const count = (
        await c.query(
          `SELECT count(*)::int AS n FROM tenant.brokerage_deals d JOIN tenant.projects pj ON pj.company_id=d.company_id AND pj.id=d.project_id JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id WHERE ${condition}`,
          args,
        )
      ).rows[0].n;
      // Contracts read newest contract first.
      const order = q.contracts ? "d.contracted_at" : "d.created_at";
      const rows = (
        await c.query(
          `${SELECT} WHERE ${condition} ORDER BY ${order} DESC,d.id LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
          [...args, q.limit, (q.page - 1) * q.limit],
        )
      ).rows;
      const from = `FROM tenant.brokerage_deals d JOIN tenant.projects pj ON pj.company_id=d.company_id AND pj.id=d.project_id JOIN tenant.leads l ON l.company_id=d.company_id AND l.id=d.lead_id`;
      const byStatus = period ? [...base, period] : base;
      const counts = (
        await c.query(
          `SELECT d.status,count(*)::int AS n ${from} WHERE ${byStatus.join(" AND ")} GROUP BY d.status`,
          baseArgs,
        )
      ).rows;
      const summary = Object.fromEntries(counts.map((x) => [x.status, x.n]));
      const periodArgs = [...baseArgs],
        byPeriod = [...base];
      if (statuses.length) byPeriod.push(statusSql(periodArgs));
      const periods = (
        await c.query(
          `SELECT count(*) FILTER(WHERE ${PERIOD.month})::int AS month,count(*) FILTER(WHERE ${PERIOD.year})::int AS year,count(*) FILTER(WHERE ${PERIOD.last_year})::int AS "lastYear" ${from} WHERE ${byPeriod.join(" AND ")}`,
          periodArgs,
        )
      ).rows[0];
      // Counts per approval state with every other filter applied.
      const apArgs = [...preApprovalArgs],
        byApproval = [...preApproval];
      if (statuses.length) byApproval.push(statusSql(apArgs));
      if (period) byApproval.push(period);
      const approvals = Object.fromEntries(
        (
          await c.query(
            `SELECT d.approval_status AS a,count(*)::int AS n ${from} WHERE ${byApproval.join(" AND ")} GROUP BY d.approval_status`,
            apArgs,
          )
        ).rows.map((x) => [x.a, x.n]),
      );
      return {
        items: rows.map((r) => out(p, r)),
        total: count,
        summary,
        periods,
        approvals,
      };
    });
  }
  async detail(p: Principal, id: string) {
    await this.access(p);
    p = readAs(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const r = await this.row(c, p, id);
      const docs = (
        await c.query(
          'SELECT id,kind,file_name AS "fileName",mime_type AS "mimeType",created_at AS "createdAt" FROM tenant.brokerage_deal_documents WHERE company_id=$1 AND deal_id=$2 ORDER BY created_at,id',
          [p.companyId, id],
        )
      ).rows;
      const events = (
        await c.query(
          'SELECT e.action,e.version,e.actor_id AS "actorId",u.name AS "actorName",e.created_at AS "createdAt" FROM tenant.brokerage_deal_events e LEFT JOIN tenant.users u ON u.company_id=e.company_id AND u.id=e.actor_id WHERE e.company_id=$1 AND e.deal_id=$2 ORDER BY e.created_at DESC,e.id DESC',
          [p.companyId, id],
        )
      ).rows;
      // Names for the people on the deal page (created / approved by).
      const people = (
        await c.query(
          "SELECT id,name FROM tenant.users WHERE company_id=$1 AND id = ANY($2::uuid[])",
          [p.companyId, [r.created_by, r.approved_by].filter(Boolean)],
        )
      ).rows;
      const nameOf = (id: string | null) =>
        people.find((u) => u.id === id)?.name ?? null;
      return {
        ...out(p, r),
        createdByName: nameOf(r.created_by),
        approvedByName: nameOf(r.approved_by),
        // What to pre-fill when approving: the developer's percentage
        // agreement in Finance, else the rate last used with this developer.
        suggestedDeveloperCommissionBps: canApprove(p)
          ? ((
              await c.query(
                `SELECT bps FROM (
                   (SELECT a.rate_bps AS bps,1 AS pick FROM tenant.fin_agreements a JOIN tenant.fin_parties f ON f.company_id=a.company_id AND f.id=a.developer_id
                     WHERE a.company_id=$1 AND f.kind='developer' AND f.reference_id=$2 AND a.active AND a.mode='percent' AND a.rate_bps>0 LIMIT 1)
                   UNION ALL
                   (SELECT d.developer_commission_bps,2 FROM tenant.brokerage_deals d
                     WHERE d.company_id=$1 AND d.developer_id=$2 AND d.id<>$3 AND d.developer_commission_bps IS NOT NULL ORDER BY d.updated_at DESC LIMIT 1)
                 ) x ORDER BY pick LIMIT 1`,
                [p.companyId, r.developer_id, r.id],
              )
            ).rows[0]?.bps ?? null)
          : undefined,
        documents: docs,
        events,
      };
    });
  }
  async deleteDocument(p: Principal, id: string, documentId: string, version: number) {
    await this.access(p, true);
    if (!canApprove(p)) throw new ForbiddenException("Admin or Sales Admin required");
    const result = await this.db.tenant(p.companyId!, async (c) => {
      const old = await this.row(c, p, id, true);
      if (old.version !== version) throw new ConflictException("Deal changed. Refresh before deleting");
      const doc = (await c.query(
        "DELETE FROM tenant.brokerage_deal_documents WHERE company_id=$1 AND deal_id=$2 AND id=$3 RETURNING file_name,kind,storage_key",
        [p.companyId, id, documentId],
      )).rows[0];
      if (!doc) throw new NotFoundException("Document not found");
      await c.query("UPDATE tenant.brokerage_deals SET version=version+1,approved_version=CASE WHEN approval_status='approved' THEN version+1 ELSE approved_version END,updated_at=now() WHERE company_id=$1 AND id=$2", [p.companyId, id]);
      const current = await this.row(c, p, id);
      await this.event(c, p, current, "updated");
      await recordTenantEvent(c, {
        companyId: p.companyId!, actorId: p.id, action: "brokerage.deal.document_deleted",
        resourceType: "brokerage_deal", resourceId: id,
        before: { documentId, fileName: doc.file_name, kind: doc.kind },
        payload: { documentId, fileName: doc.file_name, kind: doc.kind },
      });
      return { storageKey: doc.storage_key, version: current.version };
    });
    // Metadata and audit must commit before removing the object, so a failed
    // transaction can never leave an existing attachment pointing to missing data.
    if (result.storageKey) await r2Storage.delete(result.storageKey);
    return { deleted: true, version: result.version };
  }
  async document(p: Principal, id: string, documentId: string) {
    await this.access(p);
    p = readAs(p);
    return this.db.tenant(p.companyId!, async (c) => {
      await this.row(c, p, id);
      const d = (
        await c.query(
          "SELECT file_name,mime_type,content,storage_key FROM tenant.brokerage_deal_documents WHERE company_id=$1 AND deal_id=$2 AND id=$3",
          [p.companyId, id, documentId],
        )
      ).rows[0];
      if (!d) throw new NotFoundException();
      const content = d.storage_key
        ? await r2Storage.get(d.storage_key)
        : d.content;
      if (!content) throw new NotFoundException("Document content not found");
      return { ...d, content: Buffer.from(content) };
    });
  }
  async create(p: Principal, b: DealInput) {
    await this.access(p, true);
    validateDeal(b);
    if (b.status === "cancelled")
      throw new BadRequestException("A new deal cannot be cancelled");
    if (!Array.isArray(b.documents) || b.documents.length < 1)
      throw new BadRequestException("At least one document is required");
    if (b.status === "contracted" && !hasContract(b.documents))
      throw contractRequired();
    const financeEnabled = await companyFinanceEnabled(this.db, p.companyId!);
    return this.db.tenant(p.companyId!, async (c) => {
      await this.leadFromColdCall(c, p, b);
      const agentId = await this.validateLinks(c, p, b);
      // Admin approval only gates the move into a signed contract; EOI,
      // reservation and cancellation save straight through.
      const approved = b.status === "contracted" ? canApprove(p) : true;
      // Only approvers set the developer's commission; a contract they
      // save (and so approve) needs it.
      const bps = canApprove(p) ? (b.developerCommissionBps ?? null) : null;
      if (approved && b.status === "contracted" && !bps)
        throw commissionRequired();
      const id = (
        await c.query(
          "INSERT INTO tenant.brokerage_deals(company_id,lead_id,agent_id,client_name,client_phone,selling_type,status,approval_status,developer_id,project_id,unit_value_minor,details,created_by,approved_by,approved_at,approved_version,developer_commission_bps) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id",
          [
            p.companyId,
            b.leadId,
            agentId,
            b.clientName.trim(),
            b.clientPhone,
            b.sellingType,
            b.status,
            approved ? "approved" : "pending",
            b.developerId,
            b.projectId,
            b.unitValueMinor,
            JSON.stringify(b.details),
            p.id,
            approved ? p.id : null,
            approved ? new Date() : null,
            approved ? 0 : null,
            bps,
          ],
        )
      ).rows[0].id;
      await this.insertDocs(c, p, id, b.documents);
      let r = await this.row(c, p, id);
      await this.event(c, p, r, "created");
      await syncLeadWithDeals(c, p, r.lead_id, id);
      if (approved) {
        await this.claim(c, p, r, financeEnabled);
        r = await this.row(c, p, id);
      }
      return out(p, r);
    });
  }
  async update(p: Principal, id: string, b: DealUpdate) {
    await this.access(p, true);
    validateDeal(b);
    const financeEnabled = await companyFinanceEnabled(this.db, p.companyId!);
    return this.db.tenant(p.companyId!, async (c) => {
      const old = await this.row(c, p, id, true);
      if (old.version !== b.version)
        throw new ConflictException("Deal changed. Refresh before saving");
      await this.leadFromColdCall(c, p, b);
      const agentId = await this.validateLinks(c, p, b);
      if (
        b.status === "contracted" &&
        old.status !== "contracted" &&
        !hasContract(b.documents) &&
        !(
          await c.query(
            "SELECT 1 FROM tenant.brokerage_deal_documents WHERE company_id=$1 AND deal_id=$2 AND kind='contract' LIMIT 1",
            [p.companyId, id],
          )
        ).rowCount
      )
        throw contractRequired();
      if (
        old.lead_id === b.leadId &&
        old.agent_id === agentId &&
        old.client_name === b.clientName.trim() &&
        old.client_phone === b.clientPhone &&
        old.selling_type === b.sellingType &&
        old.status === b.status &&
        old.developer_id === b.developerId &&
        old.project_id === b.projectId &&
        old.unit_value_minor === b.unitValueMinor &&
        isDeepStrictEqual(old.details, b.details) &&
        !b.documents?.length &&
        (!canApprove(p) ||
          (b.developerCommissionBps ?? old.developer_commission_bps) ===
            old.developer_commission_bps)
      )
        return out(p, old);
      // Admin approval only gates the move into a signed contract; EOI,
      // reservation and cancellation save straight through.
      const approved = b.status === "contracted" ? canApprove(p) : true;
      const bps = canApprove(p)
        ? (b.developerCommissionBps ?? old.developer_commission_bps)
        : old.developer_commission_bps;
      if (approved && b.status === "contracted" && !bps)
        throw commissionRequired();
      await c.query(
        "UPDATE tenant.brokerage_deals SET lead_id=$3,agent_id=$4,client_name=$5,client_phone=$6,selling_type=$7,status=$8,approval_status=$9,rejection_reason=NULL,developer_id=$10,project_id=$11,unit_value_minor=$12,details=$13,version=version+1,approved_version=$14,approved_by=$15,approved_at=$16,developer_commission_bps=$17,updated_at=now() WHERE company_id=$1 AND id=$2",
        [
          p.companyId,
          id,
          b.leadId,
          agentId,
          b.clientName.trim(),
          b.clientPhone,
          b.sellingType,
          b.status,
          approved ? "approved" : "pending",
          b.developerId,
          b.projectId,
          b.unitValueMinor,
          JSON.stringify(b.details),
          approved ? old.version + 1 : null,
          approved ? p.id : null,
          approved ? new Date() : null,
          bps,
        ],
      );
      if (b.documents?.length) await this.insertDocs(c, p, id, b.documents);
      // Moving an approved contract out of "contracted" (usually
      // cancelling it) undoes what finance booked for it.
      if (
        old.status === "contracted" &&
        old.approval_status === "approved" &&
        b.status !== "contracted"
      ) {
        const note = await reverseDealFinance(
          this.db,
          c,
          p,
          id,
          b.status === "cancelled"
            ? "Brokerage deal cancelled"
            : "Brokerage deal no longer a contract",
        );
        await c.query(
          "UPDATE tenant.brokerage_deals SET finance_note=$3 WHERE company_id=$1 AND id=$2",
          [p.companyId, id, note],
        );
      }
      let r = await this.row(c, p, id);
      await this.event(c, p, r, "updated");
      // A deal moved to another lead changes both of them.
      if (old.lead_id !== r.lead_id)
        await syncLeadWithDeals(c, p, old.lead_id, id);
      await syncLeadWithDeals(c, p, r.lead_id, id);
      if (approved) {
        await this.claim(c, p, r, financeEnabled);
        r = await this.row(c, p, id);
      }
      return out(p, r);
    });
  }
  async decide(p: Principal, id: string, b: DealDecision) {
    await this.access(p, true);
    if (!canApprove(p)) throw new ForbiddenException("Admin approval required");
    if (b.decision === "rejected" && !b.reason?.trim())
      throw new BadRequestException("Rejection reason is required");
    const financeEnabled = await companyFinanceEnabled(this.db, p.companyId!);
    return this.db.tenant(p.companyId!, async (c) => {
      const old = await this.row(c, p, id, true);
      if (old.version !== b.version)
        throw new ConflictException("Deal changed. Refresh before approval");
      if (old.approval_status !== "pending")
        throw new ConflictException("Deal is not pending");
      const bps = b.developerCommissionBps ?? old.developer_commission_bps;
      if (b.decision === "approved" && old.status === "contracted" && !bps)
        throw commissionRequired();
      await c.query(
        "UPDATE tenant.brokerage_deals SET approval_status=$3,rejection_reason=$4,approved_version=$5,approved_by=$6,approved_at=$7,developer_commission_bps=$8,updated_at=now() WHERE company_id=$1 AND id=$2",
        [
          p.companyId,
          id,
          b.decision,
          b.decision === "rejected" ? b.reason!.trim() : null,
          b.decision === "approved" ? old.version : null,
          b.decision === "approved" ? p.id : null,
          b.decision === "approved" ? new Date() : null,
          bps ?? null,
        ],
      );
      let r = await this.row(c, p, id);
      await this.event(
        c,
        p,
        r,
        b.decision === "approved" ? "approved" : "rejected",
      );
      await syncLeadWithDeals(c, p, r.lead_id, id);
      await this.claim(c, p, r, financeEnabled);
      r = await this.row(c, p, id);
      return out(p, r);
    });
  }
  /** The Inventory section (the company's developers list) is for the owner
   * and Sales Admins only; agents pick developers in the deal form, which has
   * its own options endpoint. */
  async developers(p: Principal) {
    await this.access(p);
    if (!canApprove(p))
      throw new ForbiddenException(
        "Inventory is available to company admins and Sales Admins",
      );
    return this.db.tenant(
      p.companyId!,
      async (c) =>
        (
          await c.query(
            "SELECT id,name,version FROM tenant.brokerage_developers WHERE company_id=$1 AND archived_at IS NULL ORDER BY name",
            [p.companyId],
          )
        ).rows,
    );
  }
  async createDeveloper(p: Principal, b: DeveloperInput) {
    await this.access(p);
    this.owner(p);
    if (b.name.trim().length < 2)
      throw new BadRequestException("Developer name is required");
    return this.db.tenant(p.companyId!, async (c) => {
      const result = await c.query(
        "INSERT INTO tenant.brokerage_developers(company_id,name) VALUES($1,$2) RETURNING id,name,version",
        [p.companyId, b.name.trim()],
      );
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "brokerage.developer.created",
        resourceType: "brokerage_developer",
        resourceId: result.rows[0].id,
        after: { name: result.rows[0].name },
        payload: { id: result.rows[0].id },
      });
      return result.rows[0];
    });
  }
  async updateDeveloper(p: Principal, id: string, b: DeveloperUpdate) {
    await this.access(p);
    this.owner(p);
    if (b.name.trim().length < 2)
      throw new BadRequestException("Developer name is required");
    return this.db.tenant(p.companyId!, async (c) => {
      const old = (
        await c.query(
          "SELECT * FROM tenant.brokerage_developers WHERE company_id=$1 AND id=$2 FOR UPDATE",
          [p.companyId, id],
        )
      ).rows[0];
      if (!old || old.archived_at)
        throw new NotFoundException("Developer not found");
      if (old.version !== b.version)
        throw new ConflictException("Developer changed. Refresh before saving");
      const updated = (
        await c.query(
          "UPDATE tenant.brokerage_developers SET name=$3,version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2 RETURNING id,name,version",
          [p.companyId, id, b.name.trim()],
        )
      ).rows[0];
      await c.query(
        "UPDATE tenant.projects SET developer=jsonb_set(jsonb_set(developer,'{en}',to_jsonb($3::text)),'{ar}',to_jsonb($3::text)),version=version+1,updated_at=now() WHERE company_id=$1 AND brokerage_developer_id=$2",
        [p.companyId, id, updated.name],
      );
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "brokerage.developer.updated",
        resourceType: "brokerage_developer",
        resourceId: id,
        before: { name: old.name },
        after: { name: updated.name },
        payload: { id },
      });
      return updated;
    });
  }
  async archiveDeveloper(p: Principal, id: string, b: DeveloperArchive) {
    await this.access(p);
    this.owner(p);
    return this.db.tenant(p.companyId!, async (c) => {
      const old = (
        await c.query(
          "SELECT * FROM tenant.brokerage_developers WHERE company_id=$1 AND id=$2 FOR UPDATE",
          [p.companyId, id],
        )
      ).rows[0];
      if (!old || old.archived_at)
        throw new NotFoundException("Developer not found");
      if (old.version !== b.version)
        throw new ConflictException(
          "Developer changed. Refresh before archiving",
        );
      if (
        (
          await c.query(
            "SELECT 1 FROM tenant.projects WHERE company_id=$1 AND brokerage_developer_id=$2 AND archived_at IS NULL LIMIT 1",
            [p.companyId, id],
          )
        ).rowCount
      )
        throw new ConflictException("Archive its active projects first");
      await c.query(
        "UPDATE tenant.brokerage_developers SET archived_at=now(),version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
        [p.companyId, id],
      );
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "brokerage.developer.archived",
        resourceType: "brokerage_developer",
        resourceId: id,
        before: { name: old.name },
        payload: { id },
      });
      return { id };
    });
  }
  async createProject(p: Principal, b: BrokerageProjectInput) {
    await this.access(p);
    this.owner(p);
    if (b.name.trim().length < 2 || b.location.trim().length < 2)
      throw new BadRequestException("Project name and location are required");
    return this.db.tenant(p.companyId!, async (c) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,49}$/.test(b.code))
        throw new BadRequestException("Invalid project code");
      const policy = (
        await c.query(
          "SELECT subscription_id,projects_limit FROM platform.inventory_policy WHERE company_id=$1",
          [p.companyId],
        )
      ).rows[0];
      if (!policy?.subscription_id)
        throw new ForbiddenException("A current subscription is required");
      if (
        policy.projects_limit !== null &&
        (
          await c.query(
            "SELECT count(*)::int AS n FROM tenant.projects WHERE company_id=$1 AND archived_at IS NULL",
            [p.companyId],
          )
        ).rows[0].n >= Number(policy.projects_limit)
      )
        throw new ConflictException("Project limit reached");
      const dev = (
        await c.query(
          "SELECT name FROM tenant.brokerage_developers WHERE company_id=$1 AND id=$2 AND archived_at IS NULL",
          [p.companyId, b.developerId],
        )
      ).rows[0];
      if (!dev) throw new BadRequestException("Choose a company developer");
      const x = (
        await c.query(
          "INSERT INTO tenant.projects(company_id,code,name,developer,location,segment,brokerage_developer_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,code,name",
          [
            p.companyId,
            b.code.trim().toUpperCase(),
            JSON.stringify({ en: b.name.trim(), ar: b.name.trim() }),
            JSON.stringify({ en: dev.name, ar: dev.name }),
            JSON.stringify({ en: b.location.trim(), ar: b.location.trim() }),
            b.segment,
            b.developerId,
          ],
        )
      ).rows[0];
      await recordTenantEvent(c, {
        companyId: p.companyId!,
        actorId: p.id,
        action: "project.created",
        resourceType: "project",
        resourceId: x.id,
        after: { code: x.code },
        payload: { id: x.id, code: x.code },
      });
      return { ...x, name: name(x.name), developerId: b.developerId };
    });
  }
}
