import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateIf,
} from "class-validator";

export const STAGES = [
  "new",
  "contacted",
  "callback",
  "no_answer",
  "online_meeting",
  "offline_meeting",
  "proposal",
  "won",
  "lost",
  "not_interested",
  "needs_other_system",
  "low_budget",
] as const;
export const SOURCES = [
  "campaign",
  "website",
  "referral",
  "event",
  "cold_outreach",
  "manual",
] as const;
export const COMPANY_TYPES = ["brokerage", "office", "developer", "other"] as const;
export const ACTIVITY_KINDS = ["call", "meeting", "demo", "follow_up"] as const;

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() || null : value;
const lower = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim().toLowerCase() || null : value;

export class Version {
  @ApiProperty() @IsInt() @Min(0) declare version: number;
}

/** Fields shared by create and update; null clears an optional field. */
class LeadFields {
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 160) companyName?: string | null;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(2, 32) phone?: string | null;
  @ApiPropertyOptional() @IsOptional() @Transform(lower) @IsEmail() @Length(3, 254) email?: string | null;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 80) city?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsIn(COMPANY_TYPES) companyType?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(100000) teamSize?: number | null;
  @ApiPropertyOptional() @IsOptional() @IsIn(SOURCES) source?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 120) campaign?: string | null;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 4000) notes?: string | null;
  /** What they need when it is not a real estate CRM (e.g. "a medical clinic system"). */
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 300) otherNeed?: string | null;
  /** A second number (e.g. the office line) and what it is. */
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(2, 32) secondPhone?: string | null;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 60) secondPhoneLabel?: string | null;
  /** null = unassigned (the shared pool). */
  @ApiPropertyOptional() @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() ownerId?: string | null;
}

export class LeadInput extends LeadFields {
  @ApiProperty() @Transform(trim) @IsString() @Length(1, 120) declare fullName: string;
  @ApiPropertyOptional() @IsOptional() @IsIn(STAGES) stage?: string;
}

export class LeadChange extends LeadFields {
  @ApiProperty() @IsInt() @Min(0) declare version: number;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 120) fullName?: string;
  @ApiPropertyOptional() @IsOptional() @IsIn(STAGES) stage?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 500) lostReason?: string | null;
}

/** A campaign export: rows are checked one by one; bad or duplicate rows are skipped and reported. */
export class LeadImport {
  @ApiProperty() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @IsObject({ each: true })
  declare rows: Record<string, unknown>[];
  @ApiPropertyOptional() @IsOptional() @IsIn(SOURCES) source?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 120) campaign?: string;
  @ApiPropertyOptional() @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() ownerId?: string | null;
}

export const FEEDBACK_KINDS = ["comment", "call", "whatsapp", "meeting"] as const;
export const CALL_OUTCOMES = [
  "answered",
  "no_answer",
  "busy",
  "switched_off",
  "wrong_number",
  "call_back",
  "interested",
  "not_interested",
] as const;
/** What happened on a lead: a comment, or a call / WhatsApp / meeting with what was said. */
export class FeedbackInput {
  @ApiProperty() @IsIn(FEEDBACK_KINDS) declare kind: string;
  @ApiProperty() @Transform(trim) @IsString() @Length(1, 2000) declare note: string;
  @ApiPropertyOptional() @IsOptional() @IsIn(CALL_OUTCOMES) outcome?: string;
}

export class ActivityInput {
  @ApiProperty() @IsUUID() declare leadId: string;
  @ApiProperty() @IsIn(ACTIVITY_KINDS) declare kind: string;
  @ApiProperty() @Transform(trim) @IsString() @Length(1, 160) declare title: string;
  @ApiProperty() @IsDateString() declare startsAt: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(5) @Max(480) durationMinutes?: number;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 2000) notes?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsUUID() ownerId?: string;
}

export class ActivityChange {
  @ApiProperty() @IsInt() @Min(0) declare version: number;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 160) title?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(5) @Max(480) durationMinutes?: number;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @Length(1, 2000) notes?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsIn(["open", "done", "cancelled"]) status?: string;
}

export class CalendarRange {
  @ApiProperty() @IsDateString() declare from: string;
  @ApiProperty() @IsDateString() declare to: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() ownerId?: string;
}
