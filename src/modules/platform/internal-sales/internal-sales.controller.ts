import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { InternalSalesService, type Seller } from "./internal-sales.service.js";
import { SalesTasksService } from "./sales-tasks.service.js";
import { SalesTaskInput, SalesTaskStatus, SalesTaskUpdate } from "./sales-tasks.dto.js";
import {
  ActivityChange,
  ActivityInput,
  CalendarRange,
  FeedbackInput,
  LeadChange,
  LeadImport,
  LeadInput,
  Version,
} from "./internal-sales.dto.js";

const seller = (req: AuthRequest): Seller => ({
  id: req.principal.id,
  permissions: req.principal.permissions,
});

/** Mujez's own sales team (platform users with sales.* permissions). */
@Controller("admin/api/v1/internal-sales")
export class InternalSalesController {
  constructor(
    private readonly service: InternalSalesService,
    private readonly tasks: SalesTasksService,
  ) {}

  // ---------- Tasks ----------
  @RequireAccess(["platform"], "sales.tasks")
  @Get("tasks/options")
  taskOptions(@Req() req: AuthRequest) {
    return this.tasks.options(seller(req));
  }
  @RequireAccess(["platform"], "sales.tasks")
  @Get("tasks")
  taskList(
    @Req() req: AuthRequest,
    @Query("status") status?: string,
    @Query("group") group?: string,
    @Query("assigneeId") assigneeId?: string,
    @Query("leadId") leadId?: string,
    @Query("q") q?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    return this.tasks.list(seller(req), { status, group, assigneeId, leadId, q, page: Number(page), limit: Number(limit) });
  }
  @RequireAccess(["platform"], "sales.tasks")
  @Get("tasks/:id")
  taskDetail(@Req() req: AuthRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.tasks.detail(seller(req), id);
  }
  @RequireAccess(["platform"], "sales.tasks")
  @Post("tasks")
  taskCreate(@Req() req: AuthRequest, @Body() input: SalesTaskInput) {
    return this.tasks.create(seller(req), input);
  }
  @RequireAccess(["platform"], "sales.tasks")
  @Post("tasks/:id/update")
  taskUpdate(@Req() req: AuthRequest, @Param("id", ParseUUIDPipe) id: string, @Body() input: SalesTaskUpdate) {
    return this.tasks.update(seller(req), id, input);
  }
  @RequireAccess(["platform"], "sales.tasks")
  @Post("tasks/:id/status")
  taskStatus(@Req() req: AuthRequest, @Param("id", ParseUUIDPipe) id: string, @Body() input: SalesTaskStatus) {
    return this.tasks.status(seller(req), id, input);
  }
  @RequireAccess(["platform"], "sales.leads|sales.pipeline|sales.calendar|sales.tasks")
  @Get("options")
  options(@Req() req: AuthRequest) {
    return this.service.options(seller(req));
  }
  @RequireAccess(["platform"], "sales.leads|sales.pipeline|sales.calendar")
  @Get("leads")
  list(
    @Req() req: AuthRequest,
    @Query("search") search?: string,
    @Query("stage") stage?: string,
    @Query("ownerId") ownerId?: string,
    @Query("source") source?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    return this.service.list(seller(req), {
      search,
      stage,
      ownerId: ownerId === "none" || /^[0-9a-f-]{36}$/i.test(ownerId ?? "") ? ownerId : undefined,
      source,
      page: Number(page),
      limit: Number(limit),
    });
  }
  @RequireAccess(["platform"], "sales.leads")
  @Post("leads")
  create(@Req() req: AuthRequest, @Body() input: LeadInput) {
    return this.service.create(seller(req), input);
  }
  @RequireAccess(["platform"], "sales.leads")
  @Post("leads/import")
  import(@Req() req: AuthRequest, @Body() input: LeadImport) {
    return this.service.import(seller(req), input);
  }
  @RequireAccess(["platform"], "sales.leads|sales.pipeline|sales.calendar")
  @Get("leads/:id")
  detail(@Req() req: AuthRequest, @Param("id", ParseUUIDPipe) id: string) {
    return this.service.detail(seller(req), id);
  }
  @RequireAccess(["platform"], "sales.leads|sales.pipeline")
  @Post("leads/:id")
  update(
    @Req() req: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: LeadChange,
  ) {
    return this.service.update(seller(req), id, input);
  }
  @RequireAccess(["platform"], "sales.leads|sales.pipeline")
  @Post("leads/:id/feedback")
  feedback(
    @Req() req: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: FeedbackInput,
  ) {
    return this.service.feedback(seller(req), id, input);
  }
  @RequireAccess(["platform"], "sales.leads")
  @Post("leads/:id/archive")
  archive(
    @Req() req: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: Version,
  ) {
    return this.service.archive(seller(req), id, input);
  }
  @RequireAccess(["platform"], "sales.calendar")
  @Get("calendar")
  calendar(@Req() req: AuthRequest, @Query() q: CalendarRange) {
    return this.service.calendar(seller(req), q);
  }
  @RequireAccess(["platform"], "sales.calendar")
  @Post("activities")
  addActivity(@Req() req: AuthRequest, @Body() input: ActivityInput) {
    return this.service.addActivity(seller(req), input);
  }
  @RequireAccess(["platform"], "sales.calendar")
  @Post("activities/:id")
  changeActivity(
    @Req() req: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() input: ActivityChange,
  ) {
    return this.service.changeActivity(seller(req), id, input);
  }
}
