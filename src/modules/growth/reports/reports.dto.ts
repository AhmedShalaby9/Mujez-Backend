import { IsIn, IsOptional, IsUUID, Matches } from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { SalesRequest } from "../../sales/leads/leads.dto.js";
export class ReportQuery {
  @IsOptional()
  @IsIn(["month", "quarter", "ytd"])
  @ApiPropertyOptional({ default: "quarter" })
  period = "quarter";
  @IsOptional() @IsIn(["res", "com"]) @ApiPropertyOptional() segment?: string;
}
export class ReportExport extends SalesRequest {
  @IsIn(["month", "quarter", "ytd"]) @ApiProperty() declare period: string;
  @IsOptional() @IsIn(["res", "com"]) @ApiPropertyOptional() segment?: string;
  @IsOptional() @IsIn(["en", "ar"]) @ApiPropertyOptional() lang = "en";
}
export class OverviewQuery {
  @IsOptional() @IsIn(["res", "com"]) @ApiPropertyOptional() segment?: string;
}
export class DailyReportQuery {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @ApiPropertyOptional({ description: "Cairo calendar day, YYYY-MM-DD; default today" })
  date?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() teamId?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() agentId?: string;
}
export class PeriodReportQuery {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @ApiPropertyOptional({ description: "First Cairo day, YYYY-MM-DD; default 30 days ago" })
  from?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @ApiPropertyOptional({ description: "Last Cairo day, YYYY-MM-DD; default today" })
  to?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() teamId?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() agentId?: string;
  @IsOptional() @IsIn(["res", "com"]) @ApiPropertyOptional() segment?: string;
}
