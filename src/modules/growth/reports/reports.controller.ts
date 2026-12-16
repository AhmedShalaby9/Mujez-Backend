import { Controller, Get, Post, Req, Query, Body } from "@nestjs/common";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { CompanyReportsService } from "./reports.service.js";
import { CompanyOverviewService } from "./company-overview.service.js";
import {
  ReportQuery,
  ReportExport,
  OverviewQuery,
  DailyReportQuery,
  PeriodReportQuery,
} from "./reports.dto.js";
import { DailyReportService } from "./daily-report.service.js";
import { PeriodReportService } from "./period-report.service.js";
@RequireAccess(["company_admin"], "reports.read")
@Controller("api/v1/reports")
export class CompanyReportsController {
  constructor(private readonly s: CompanyReportsService) {}
  @Get() report(@Req() r: AuthRequest, @Query() q: ReportQuery) {
    return this.s.report(r.principal, q);
  }
  @Post("export") @RequireAccess(["company_admin"], "reports.export") export(
    @Req() r: AuthRequest,
    @Body() b: ReportExport,
  ) {
    return this.s.export(r.principal, b);
  }
  @Post("export-pdf") @RequireAccess(["company_admin"], "reports.export") exportPdf(
    @Req() r: AuthRequest,
    @Body() b: ReportExport,
  ) {
    return this.s.exportPdf(r.principal, b);
  }
}
@RequireAccess(["company_admin", "company_user"])
@Controller("api/v1/company-overview")
export class CompanyOverviewController {
  constructor(private readonly s: CompanyOverviewService) {}
  @Get() overview(@Req() r: AuthRequest, @Query() q: OverviewQuery) {
    return this.s.overview(r.principal, q.segment);
  }
}

/** Daily activity: company-wide for company reports, or a Team Leader's own team. */
@RequireAccess(["company_admin", "company_user"])
@Controller("api/v1/reports/daily")
export class DailyReportController {
  constructor(private readonly service: DailyReportService) {}
  @Get() daily(@Req() r: AuthRequest, @Query() q: DailyReportQuery) {
    return this.service.daily(r.principal, q);
  }
}

/** Sales & pipeline, Cold calls and Team performance tabs, for a date range. */
@RequireAccess(["company_admin", "company_user"])
@Controller("api/v1/reports/period")
export class PeriodReportController {
  constructor(private readonly service: PeriodReportService) {}
  @Get() period(@Req() r: AuthRequest, @Query() q: PeriodReportQuery) {
    return this.service.period(r.principal, q);
  }
}
