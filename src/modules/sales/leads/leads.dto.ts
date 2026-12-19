import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from "class-validator";
const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;
const trimTags = ({ value }: { value: unknown }) =>
  Array.isArray(value)
    ? value.map((v) => String(v).trim()).filter(Boolean)
    : value;
export const STAGES = [
  "new",
  "attempting",
  "contacted",
  "qualified",
  "nurturing",
  "unresponsive",
  "viewing",
  "offer",
  "contract",
  "won",
  "lost",
  "unqualified",
] as const;
export const BROKERAGE_LEAD_STATUSES = [
  "new_lead",
  "call_back",
  "hot_case",
  "low_budget",
  "no_answer",
  "non_potential",
  "potential",
  "resale",
  "wrong_number",
  "switched_off",
  "whatsapp",
  "closed_deal",
  "closed_outside",
  "eoi",
  "reserved",
  "meeting_scheduled",
  "meeting_done",
] as const;
export type BrokerageLeadStatus = (typeof BROKERAGE_LEAD_STATUSES)[number];
/** Stages that take a lead out of the active pipeline. */
export const CLOSED_STAGES = ["won", "lost", "unqualified"] as const;
/** Property types; shared by brokerage deal units and the lead "what they
 * want" dropdown so both use the same vocabulary. */
export const UNIT_TYPES = [
  "Stand alone",
  "Apartment",
  "Duplex",
  "Town House",
  "Twin House",
  "iVilla",
  "office",
  "shop",
  "Administrative",
  "Medical",
  "building",
  "Pent House",
  "Chalet",
  "Land",
  "Villa",
  "Studio",
  "Cabin",
  "Multiple Family",
  "Multi & Single Family",
  "Sky Panorama",
  "Ground Floor",
  "Hotel Apartments",
  "Apartment 4BR",
  "One Story Villa",
  "I-villa Garden - 3 BRs",
  "Skyvilla - 3 BRs",
  "Millennial - 1 BR",
  "Garden Millennial - 1 BR",
  "Millennial - 2 BR",
  "Millennial - 3 BR",
  "Garden Millennial - 2 BR",
  "Garden Millennial - 3 BR",
];
export const FINISHING_TYPES = [
  "Core & Shell",
  "Semi Finished",
  "Finished",
  "Super Lux",
  "Ultra Super Lux",
];
/** "a,b,c" (or repeated query params) as a list of trimmed values. */
const commaList = ({ value }: { value: unknown }) =>
  (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map((v) => String(v).trim())
    .filter(Boolean);
export class SalesQuery {
  @IsOptional()
  @Matches(/^(0|[1-9][0-9]{0,17})$/)
  @ApiPropertyOptional()
  budgetMinMinor?: string;
  @IsOptional()
  @Matches(/^(0|[1-9][0-9]{0,17})$/)
  @ApiPropertyOptional()
  budgetMaxMinor?: string;
  @IsOptional() @IsIn(["res", "com"]) @ApiPropertyOptional() segment?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() ownerId?: string;
  /** Leads owned by a sales team's members or its leader. */
  @IsOptional() @IsUUID() @ApiPropertyOptional() teamId?: string;
  /** Only leads with no owner yet (the owner's assignment queue). */
  @IsOptional()
  @IsIn(["true"])
  @ApiPropertyOptional({ enum: ["true"] })
  unassigned?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() campaignId?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  @ApiPropertyOptional({ type: Number, default: 1 })
  page = 1;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @ApiPropertyOptional({ type: Number, default: 50 })
  limit = 50;
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(trim)
  @ApiPropertyOptional({ type: String })
  q?: string;
  @IsOptional()
  @IsIn(STAGES)
  @ApiPropertyOptional({ type: String, enum: STAGES })
  stage?: string;
  @IsOptional()
  @IsIn(BROKERAGE_LEAD_STATUSES)
  @ApiPropertyOptional({ type: String, enum: BROKERAGE_LEAD_STATUSES })
  leadStatus?: BrokerageLeadStatus;
  @IsOptional()
  @IsIn(["active", "archived", "all"])
  @ApiPropertyOptional({ type: String })
  archived?: string;
  /** The project the client asked about. */
  @IsOptional() @IsUUID() @ApiPropertyOptional() projectId?: string;
  /** Where the contact came from (lead source / cold-call source). */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(trim)
  @ApiPropertyOptional({ type: String })
  source?: string;
  /** No activity for at least this many days. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  @ApiPropertyOptional({ type: Number })
  idleDays?: number;
  /** Follow-ups by Cairo day: overdue (before today), today, due (today or
   * earlier), week (the next 7 days), none (no follow-up set). */
  @IsOptional()
  @IsIn(["due", "overdue", "today", "week", "none"])
  @ApiPropertyOptional({ enum: ["due", "overdue", "today", "week", "none"] })
  followUp?: string;
  /** Several at once, comma separated: salespeople, statuses, sources,
   * projects and unit types. */
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID("all", { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated user ids" })
  ownerIds?: string[];
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(50)
  @IsIn(BROKERAGE_LEAD_STATUSES, { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated lead statuses" })
  leadStatuses?: string[];
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated sources" })
  sources?: string[];
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID("all", { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated project ids" })
  projectIds?: string[];
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(50)
  @IsIn(UNIT_TYPES, { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated unit types" })
  unitTypes?: string[];
  /** Created on or after / on or before this Cairo date (YYYY-MM-DD). */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @ApiPropertyOptional({ type: String })
  createdFrom?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @ApiPropertyOptional({ type: String })
  createdTo?: string;
  /** A unit type named in what the client wants (free text). */
  @IsOptional()
  @IsIn(UNIT_TYPES)
  @ApiPropertyOptional({ type: String })
  unitType?: string;
  /** With (true) or without (false) a deal. */
  @IsOptional()
  @IsIn(["true", "false"])
  @ApiPropertyOptional({ enum: ["true", "false"] })
  hasDeal?: string;
  /** Also return the counts behind the app's quick chips and status list. */
  @IsOptional()
  @IsIn(["true"])
  @ApiPropertyOptional({ enum: ["true"] })
  counts?: string;
}
/** The pipeline list: the sales filters plus leads-only / cold-calls-only.
 * Kept out of SalesQuery, whose subclasses (documents) use `kind` themselves. */
export class PipelineQuery extends SalesQuery {
  @IsOptional()
  @IsIn(["lead", "cold_call"])
  @ApiPropertyOptional({ enum: ["lead", "cold_call"] })
  kind?: string;
}
export class SalesRequest {
  @IsUUID()
  @ApiProperty({ type: String, format: "uuid" })
  declare requestId: string;
}
export class LeadInput extends SalesRequest {
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  @ApiPropertyOptional({ nullable: true })
  email?: string | null;
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ type: String, nullable: true })
  campaignId?: string | null;
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(160)
  @ApiProperty({ type: String })
  declare name: string;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(160)
  @ApiPropertyOptional({ type: String })
  nameAr?: string;
  @IsString()
  @MinLength(8)
  @MaxLength(40)
  @ApiProperty({ type: String })
  declare phone: string;
  @IsOptional()
  @IsIn(["res", "com"])
  @ApiPropertyOptional({ type: String, nullable: true })
  segment?: string | null;
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  projectId?: string | null;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(2000)
  @ApiPropertyOptional({ type: String })
  firstComment?: string;
  @IsString()
  @Transform(trim)
  @MaxLength(1000)
  @ApiProperty({ type: String })
  declare want: string;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(1000)
  @ApiPropertyOptional({ type: String })
  wantAr?: string;
  @IsOptional()
  @Matches(/^(0|[1-9][0-9]{0,17})$/)
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: "Integer EGP minor units as a string",
  })
  budgetMinor?: string | null;
  @IsIn([
    "manual",
    "referral",
    "website",
    "phone",
    "walk_in",
    "social",
    "other",
  ])
  @ApiProperty({ type: String })
  declare source: string;
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  ownerId?: string | null;
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  @ApiPropertyOptional({ type: Number, nullable: true })
  score?: number | null;
  @IsOptional()
  @IsIn(["create", "link"])
  @ApiPropertyOptional({ type: String })
  duplicateMode?: string;
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ type: String, format: "uuid" })
  duplicateOf?: string;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(10)
  @MaxLength(500)
  @ApiPropertyOptional({ type: String })
  reason?: string;
}
export class LeadUpdate extends LeadInput {
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
}
export class StageChange extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsIn([...STAGES, "reopen"])
  @ApiProperty({ type: String, enum: [...STAGES, "reopen"] })
  declare stage: string;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(500)
  @ApiPropertyOptional({ type: String })
  reason?: string;
}
export class BrokerageLeadStatusChange extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsIn(BROKERAGE_LEAD_STATUSES)
  @ApiProperty({ type: String, enum: BROKERAGE_LEAD_STATUSES })
  declare status: BrokerageLeadStatus;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MaxLength(500)
  @ApiPropertyOptional({ type: String })
  reason?: string;
}
export class LeadArchive extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsIn(["archive", "restore"])
  @ApiProperty({ type: String })
  declare action: string;
  @IsString()
  @Transform(trim)
  @MinLength(10)
  @MaxLength(500)
  @ApiProperty({ type: String })
  declare reason: string;
}
export class LeadNote extends SalesRequest {
  @IsOptional()
  @IsIn(["note", "call", "whatsapp", "viewing", "email"])
  @ApiPropertyOptional()
  kind?: string;
  @IsOptional()
  @IsIn([
    "answered",
    "interested",
    "call_back",
    "no_answer",
    "busy",
    "switched_off",
    "wrong_number",
    "not_interested",
    "closed_outside",
  ])
  @ApiPropertyOptional()
  outcome?: string;
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsString()
  @Transform(trim)
  @MinLength(1)
  @MaxLength(2000)
  @ApiProperty({ type: String })
  declare note: string;
}
export class ActivityQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({ type: Number, default: 1 })
  page = 1;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @ApiPropertyOptional({ type: Number, default: 50 })
  limit = 50;
}
export class DealInput extends SalesRequest {
  @IsUUID()
  @ApiProperty({ type: String, format: "uuid" })
  declare leadId: string;
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(200)
  @ApiProperty({ type: String })
  declare title: string;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(200)
  @ApiPropertyOptional({ type: String })
  titleAr?: string;
  @IsIn(["sale", "lease"]) @ApiProperty({ type: String }) declare type: string;
  @Matches(/^(0|[1-9][0-9]{0,17})$/)
  @ApiProperty({
    type: String,
    description: "Integer EGP minor units as a string",
  })
  declare valueMinor: string;
}
export class DealUpdate extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(200)
  @ApiProperty({ type: String })
  declare title: string;
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(200)
  @ApiPropertyOptional({ type: String })
  titleAr?: string;
  @IsIn(["sale", "lease"]) @ApiProperty({ type: String }) declare type: string;
  @Matches(/^(0|[1-9][0-9]{0,17})$/)
  @ApiProperty({
    type: String,
    description: "Integer EGP minor units as a string",
  })
  declare valueMinor: string;
}
export class LeadTagsChange extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
  @IsArray()
  @ArrayMaxSize(15)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  @Transform(trimTags)
  @ApiProperty({ type: [String] })
  declare tags: string[];
}
export class BulkLeadRef {
  @IsUUID() @ApiProperty({ type: String, format: "uuid" }) declare id: string;
  @IsInt() @Min(0) @ApiProperty({ type: Number }) declare version: number;
}
export class BulkLeadsRequest extends SalesRequest {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => BulkLeadRef)
  @ApiProperty({ type: [BulkLeadRef] })
  declare items: BulkLeadRef[];
}
export class BulkAssign extends BulkLeadsRequest {
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  ownerId?: string | null;
}
export class BulkStage extends BulkLeadsRequest {
  @IsIn([...STAGES, "reopen"])
  @ApiProperty({ type: String, enum: [...STAGES, "reopen"] })
  declare stage: string;
}
export class BulkStatus extends BulkLeadsRequest {
  @IsIn(BROKERAGE_LEAD_STATUSES)
  @ApiProperty({ type: String, enum: BROKERAGE_LEAD_STATUSES })
  declare status: BrokerageLeadStatus;
}
export class BulkTags extends BulkLeadsRequest {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  @Transform(trimTags)
  @ApiProperty({ type: [String] })
  declare tags: string[];
}
