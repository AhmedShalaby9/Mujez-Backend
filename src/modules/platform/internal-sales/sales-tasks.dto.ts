import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Min, ValidateIf } from "class-validator";

export const TASK_GROUPS = ["overdue", "today", "tomorrow", "week", "later"] as const;
export const TASK_PRIORITIES = ["high", "med", "low"] as const;
const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class SalesTaskInput {
  @ApiProperty() @Transform(trim) @IsString() @Length(1, 200) declare title: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(0, 2000) description?: string;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() leadId?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() assigneeId?: string | null;
  @ApiPropertyOptional() @IsOptional() @Matches(DAY) dueDate?: string;
  @ApiPropertyOptional() @IsOptional() @IsIn(TASK_PRIORITIES) priority?: string;
}
export class SalesTaskUpdate extends SalesTaskInput {
  @ApiProperty() @IsInt() @Min(1) declare version: number;
}
export class SalesTaskStatus {
  @ApiProperty() @IsInt() @Min(1) declare version: number;
  @ApiProperty() @IsIn(["complete", "reopen", "cancel"]) declare action: "complete" | "reopen" | "cancel";
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(10, 500) reason?: string;
}
export interface SalesTaskQuery {
  status?: string;
  group?: string;
  assigneeId?: string;
  leadId?: string;
  q?: string;
  page?: number;
  limit?: number;
}
