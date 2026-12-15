import { Injectable, Controller, Get, Post, Param, Body, Req, ConflictException, NotFoundException, BadRequestException, ForbiddenException, Inject } from "@nestjs/common";
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, Min, Length, MaxLength } from "class-validator";
import { Transform } from "class-transformer";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { recordPlatformEvent } from "../../../infrastructure/outbox/domain-events.js";
import { Public, RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { ENV, type Environment } from "../../../config/env.js";
import { seal } from "../../identity/welcome/welcome.service.js";
import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import type { Request } from "express";

export class IntegrationChange {
  @ApiProperty() @IsInt() @Min(0) declare version: number;
  @ApiProperty() @IsBoolean() declare enabled: boolean;
  @ApiProperty() @IsString() @Length(5, 500) @Transform(({ value }) => typeof value === "string" ? value.trim() : value) declare reason: string;
}
export class MetaConnectionInput {
  @ApiProperty() @IsUUID() declare companyId: string;
  @ApiProperty() @IsString() @Length(1, 120) declare pageId: string;
  @ApiProperty() @IsString() @Length(1, 500) declare pageAccessToken: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) businessId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) instagramId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) adAccountId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() projectId?: string;
}

@Injectable()
export class IntegrationsService {
  constructor(private readonly db: DatabaseService, @Inject(ENV) private readonly env: Environment) {}
  async catalog() {
    return this.db.platform(async (c) => {
      const rows = (await c.query("SELECT * FROM platform.integrations ORDER BY category,key")).rows;
      const events = (await c.query("SELECT integration_key,enabled,reason,created_at FROM (SELECT *,row_number() OVER (PARTITION BY integration_key ORDER BY created_at DESC,id DESC) AS n FROM platform.integration_changes) e WHERE n<=20 ORDER BY created_at DESC")).rows;
      const configured = (await c.query("SELECT count(*)::int AS n FROM platform.meta_connections WHERE status='active'")).rows[0]?.n ?? 0;
      return rows.map((r) => ({ key: r.key, nameEn: r.name.en, nameAr: r.name.ar, category: r.category, enabled: r.enabled, version: r.version, status: r.enabled ? "unconfigured" : "disabled", connectorReady: r.key === "meta_lead_ads", companies: r.key === "meta_lead_ads" ? configured : 0, lastSync: null, errors24h: null, webhookUrl: r.key === "meta_lead_ads" ? "/api/v1/integrations/meta/webhook" : null, credentialConfigured: r.key === "meta_lead_ads" ? configured > 0 : false, log: events.filter((e) => e.integration_key === r.key).map((e) => ({ time: new Date(e.created_at).toISOString(), messageEn: (e.enabled ? "Requested enabled: " : "Disabled: ") + e.reason, messageAr: (e.enabled ? "طلب التفعيل: " : "إيقاف: ") + e.reason })) }));
    });
  }
  async update(key: string, input: IntegrationChange, actor: string) {
    return this.db.platform(async (c) => {
      const before = (await c.query("SELECT * FROM platform.integrations WHERE key=$1 FOR UPDATE", [key])).rows[0];
      if (!before) throw new NotFoundException("Integration not found");
      if (before.version !== input.version) throw new ConflictException("Integration changed. Refresh first.");
      await c.query("UPDATE platform.integrations SET enabled=$2,version=version+1,updated_at=now() WHERE key=$1", [key, input.enabled]);
      await c.query("INSERT INTO platform.integration_changes(integration_key,enabled,reason,actor_id) VALUES ($1,$2,$3,$4)", [key, input.enabled, input.reason, actor]);
      await recordPlatformEvent(c, { actorId: actor, action: "integration.settings_changed", resourceType: "integration", resourceId: before.id, before: { enabled: before.enabled }, after: { key, enabled: input.enabled, reason: input.reason }, payload: { key, enabled: input.enabled } });
      return { status: "saved", operational: false };
    });
  }
  async listMetaConnections() { return this.db.platform(async (c) => (await c.query("SELECT id,company_id,business_id,page_id,instagram_id,ad_account_id,project_id,status,webhook_subscribed,last_sync_at,last_error,created_at,updated_at FROM platform.meta_connections ORDER BY created_at DESC")).rows); }
  async upsertMetaConnection(input: MetaConnectionInput, actor: string) {
    if (!this.env.WELCOME_ENCRYPTION_KEY) throw new BadRequestException("WELCOME_ENCRYPTION_KEY is required before configuring Meta");
    if (input.projectId && !(await this.db.tenant(input.companyId, (c) => c.query("SELECT 1 FROM tenant.projects WHERE company_id=$1 AND id=$2 AND archived_at IS NULL", [input.companyId, input.projectId]))).rowCount)
      throw new BadRequestException("Choose an active project that belongs to this company");
    const id = randomUUID();
    const encrypted = seal(input.pageAccessToken, this.env.WELCOME_ENCRYPTION_KEY, `meta:${id}`);
    return this.db.platform(async (c) => {
      const row = (await c.query("INSERT INTO platform.meta_connections(id,company_id,business_id,page_id,instagram_id,ad_account_id,project_id,page_access_token) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(page_id) DO UPDATE SET company_id=EXCLUDED.company_id,business_id=EXCLUDED.business_id,instagram_id=EXCLUDED.instagram_id,ad_account_id=EXCLUDED.ad_account_id,project_id=EXCLUDED.project_id,page_access_token=EXCLUDED.page_access_token,status='active',last_error=NULL,updated_at=now() RETURNING id,company_id,page_id,instagram_id,ad_account_id,project_id,status,webhook_subscribed,updated_at", [id,input.companyId,input.businessId ?? null,input.pageId,input.instagramId ?? null,input.adAccountId ?? null,input.projectId ?? null,encrypted])).rows[0];
      await recordPlatformEvent(c, { actorId: actor, action: "meta.connection_configured", resourceType: "meta_connection", resourceId: row.id, after: { companyId: row.company_id, pageId: row.page_id, projectId: row.project_id }, payload: { pageId: row.page_id } });
      return row;
    });
  }
  async ingestWebhook(body: any) {
    const entries = Array.isArray(body?.entry) ? body.entry : [];
    let accepted = 0;
    await this.db.platform(async (c) => {
      for (const entry of entries) {
        const pageId = String(entry?.id ?? "");
        const connection = pageId ? (await c.query("SELECT id FROM platform.meta_connections WHERE page_id=$1 AND status='active'", [pageId])).rows[0] : null;
        if (!connection) continue;
        for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
          if (change?.field !== "leadgen" || !change?.value?.leadgen_id) continue;
          const inserted = await c.query("INSERT INTO platform.meta_lead_events(connection_id,leadgen_id,payload) VALUES($1,$2,$3) ON CONFLICT(leadgen_id) DO NOTHING", [connection.id, String(change.value.leadgen_id), change.value]);
          accepted += inserted.rowCount ?? 0;
        }
      }
    });
    return { received: true, accepted };
  }
  verifySignature(req: Request & { rawBody?: Buffer }) {
    if (!this.env.META_APP_SECRET) return this.env.NODE_ENV !== "production";
    const header = req.header("x-hub-signature-256") ?? "";
    const raw = req.rawBody;
    if (!raw || !header.startsWith("sha256=")) return false;
    const expected = Buffer.from("sha256=" + createHmac("sha256", this.env.META_APP_SECRET).update(raw).digest("hex"));
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}

@Controller("admin/api/v1/integrations")
export class IntegrationsController {
  constructor(private readonly service: IntegrationsService) {}
  @Get() @RequireAccess(["platform"], "integrations") catalog() { return this.service.catalog(); }
  @Post(":key/update") @RequireAccess(["platform"], "integrations") update(@Param("key") key: string, @Body() input: IntegrationChange, @Req() req: AuthRequest) { return this.service.update(key, input, req.principal.id); }
  @Get("meta/connections") @RequireAccess(["platform"], "integrations") metaConnections() { return this.service.listMetaConnections(); }
  @Post("meta/connections") @RequireAccess(["platform"], "integrations") configureMeta(@Body() input: MetaConnectionInput, @Req() req: AuthRequest) { return this.service.upsertMetaConnection(input, req.principal.id); }
}

@Controller("api/v1/integrations/meta")
export class MetaWebhookController {
  constructor(private readonly service: IntegrationsService, @Inject(ENV) private readonly env: Environment) {}
  @Get("webhook") @Public() verify(@Req() req: Request) {
    const q = req.query as Record<string, string>;
    if (q["hub.mode"] !== "subscribe" || !this.env.META_WEBHOOK_VERIFY_TOKEN || q["hub.verify_token"] !== this.env.META_WEBHOOK_VERIFY_TOKEN) throw new ForbiddenException();
    return q["hub.challenge"];
  }
  @Post("webhook") @Public() async webhook(@Req() req: Request & { rawBody?: Buffer }, @Body() body: any) {
    if (!this.service.verifySignature(req)) throw new ForbiddenException();
    return this.service.ingestWebhook(body);
  }
}
