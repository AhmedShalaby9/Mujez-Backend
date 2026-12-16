import { Module } from "@nestjs/common";
import { SalesLeadsModule } from "../../sales/leads/leads.module.js";
import { CompanyReportsService } from "./reports.service.js";
import { CompanyOverviewService } from "./company-overview.service.js";
import { DailyReportService } from "./daily-report.service.js";
import { PeriodReportService } from "./period-report.service.js";
import {
  CompanyReportsController,
  CompanyOverviewController,
  DailyReportController,
  PeriodReportController,
} from "./reports.controller.js";
@Module({
  imports: [SalesLeadsModule],
  providers: [CompanyReportsService, CompanyOverviewService, DailyReportService, PeriodReportService],
  controllers: [DailyReportController, PeriodReportController, CompanyReportsController, CompanyOverviewController],
})
export class GrowthReportsModule {}
