import {
  Controller,
  Get,
  Post,
  Body,
  Req,
  Param,
  Query,
  ParseUUIDPipe,
} from "@nestjs/common";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { SalesService } from "../leads/sales.service.js";
import { ColdCallsService } from "../cold-calls/cold-calls.service.js";
import {
  PipelineQuery,
  SalesQuery,
  DealInput,
  DealUpdate,
  StageChange,
} from "../leads/leads.dto.js";
@RequireAccess(["company_admin", "company_user"], "pipeline.read")
@Controller("api/v1/pipeline")
export class PipelineController {
  constructor(
    private readonly service: SalesService,
    private readonly coldCalls: ColdCallsService,
  ) {}
  /** Cold calls marked onto the board never create a tenant.leads row, so
   * they're fetched separately and merged in here -- only on the first
   * page, since (unlike leads) they aren't paginated on their own and the
   * frontend accumulates pages as it loads more. */
  @Get() async list(@Req() req: AuthRequest, @Query() q: PipelineQuery) {
    // kind: leads only, or cold calls only (no leads at all).
    const all = await this.service.pipeline(req.principal, q);
    const result =
      q.kind === "cold_call"
        ? {
            ...all,
            items: [],
            total: 0,
            stats: all.stats.map((s) => ({ ...s, count: 0, saleMinor: "0", unsetCount: 0 })),
          }
        : all;
    if (q.page > 1) return result;
    // The same filters narrow the cold calls on the board.
    const coldCalls =
      q.kind === "lead" ? [] : await this.coldCalls.boardItems(req.principal, q);
    return {
      ...result,
      items: [
        ...coldCalls.map((r) => ({
          id: "cc:" + r.id,
          kind: "cold_call" as const,
          coldCallId: r.id,
          opportunityId: null,
          leadId: null,
          leadReference: null,
          title: null,
          contact: { en: r.name, ar: r.name },
          reference: r.phone,
          phone: r.phone,
          valueMinor: null,
          type: null,
          owner: r.owner_user_id
            ? { id: r.owner_user_id, name: r.owner_name }
            : null,
          stage: null,
          brokerageStatus: r.pipeline_status,
          segment: null,
          stageChangedAt: r.updated_at
            ? new Date(r.updated_at).toISOString()
            : null,
          version: r.version,
          leadVersion: null,
          sample: false,
          lastComment: r.last_comment ?? null,
          lastActivityAt: r.last_activity_at
            ? new Date(r.last_activity_at).toISOString()
            : null,
          followUpOn: r.follow_up_on ?? null,
          archived: false,
        })),
        ...result.items,
      ],
      stats: result.stats.map((s) => ({
        ...s,
        count:
          s.count +
          coldCalls.filter((r) => r.pipeline_status === s.stage).length,
      })),
      total: result.total + coldCalls.length,
    };
  }
  @Get("filter-options") filterOptions(@Req() req: AuthRequest) {
    return this.service.pipelineFilterOptions(req.principal);
  }
  @Get("lead-options") options(
    @Req() req: AuthRequest,
    @Query() q: SalesQuery,
  ) {
    return this.service.leadOptions(req.principal, q);
  }
  @Post()
  @RequireAccess(["company_admin", "company_user"], "pipeline.manage")
  create(@Req() req: AuthRequest, @Body() b: DealInput) {
    return this.service.createDeal(req.principal, b);
  }
  @Post(":id/update")
  @RequireAccess(["company_admin", "company_user"], "pipeline.manage")
  update(
    @Req() req: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: DealUpdate,
  ) {
    return this.service.updateDeal(req.principal, id, b);
  }
  @Post(":id/stage")
  @RequireAccess(["company_admin", "company_user"], "pipeline.manage")
  stage(
    @Req() req: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: StageChange,
  ) {
    return this.service.stage(req.principal, id, b, true);
  }
}
