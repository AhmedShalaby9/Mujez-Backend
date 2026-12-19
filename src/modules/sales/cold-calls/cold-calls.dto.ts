import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  Matches,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  ValidateIf,
} from "class-validator";
import { SalesRequest, BROKERAGE_LEAD_STATUSES } from "../leads/leads.dto.js";
export const CALL_OUTCOMES = [
  "answered",
  "no_answer",
  "whatsapp",
  "busy",
  "switched_off",
  "wrong_number",
  "not_interested",
  "closed_outside",
  "interested",
  "callback",
] as const;
/** "a,b,c" (or repeated query params) as a list of trimmed values. */
const commaList = ({ value }: { value: unknown }) =>
  (Array.isArray(value) ? value : String(value ?? "").split(","))
    .map((v) => String(v).trim())
    .filter(Boolean);
/** A Cairo calendar date, YYYY-MM-DD. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export class ColdQuery {
  @IsOptional()
  @IsIn(["assigned", "unassigned", "returned"])
  @ApiPropertyOptional()
  assignment?: string;
  @IsOptional() @IsIn(["mine", "all"]) @ApiPropertyOptional() view?: string;
  @IsOptional()
  @IsIn(["all", "due", "today", "upcoming", "scheduled"])
  @ApiPropertyOptional()
  callback?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() ownerId?: string;
  /** Contacts owned by a sales team's members or its leader. */
  @IsOptional() @IsUUID() @ApiPropertyOptional() teamId?: string;
  /** Several owners at once (comma-separated). */
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID("all", { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated user ids" })
  ownerIds?: string[];
  /** Several sales teams at once (comma-separated). */
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID("all", { each: true })
  @ApiPropertyOptional({ type: String, description: "Comma-separated team ids" })
  teamIds?: string[];
  /** Several sources at once: repeat the parameter (names may hold commas). */
  @IsOptional()
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : [value]).map((v) => String(v ?? "").trim()).filter(Boolean),
  )
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  @ApiPropertyOptional({ type: [String], description: "Repeat for several sources" })
  sources?: string[];
  @IsOptional()
  @IsIn([...CALL_OUTCOMES, "none"])
  @ApiPropertyOptional({ description: '"none" = never called yet' })
  outcome?: string;
  /** Several last outcomes at once; "none" = never called yet. */
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(20)
  @IsIn([...CALL_OUTCOMES, "none"], { each: true })
  @ApiPropertyOptional({
    type: String,
    description: 'Comma-separated last outcomes; "none" = never called yet',
  })
  outcomes?: string[];
  /** Added on or after / on or before this Cairo date (YYYY-MM-DD). */
  @IsOptional() @Matches(DAY) @ApiPropertyOptional() addedFrom?: string;
  @IsOptional() @Matches(DAY) @ApiPropertyOptional() addedTo?: string;
  /** Last called on or after / on or before this Cairo date (YYYY-MM-DD). */
  @IsOptional() @Matches(DAY) @ApiPropertyOptional() calledFrom?: string;
  @IsOptional() @Matches(DAY) @ApiPropertyOptional() calledTo?: string;
  @IsOptional() @IsString() @MaxLength(100) @ApiPropertyOptional() q?: string;
  @IsOptional()
  @IsString()
  @MaxLength(120)
  @ApiPropertyOptional()
  source?: string;
  @IsOptional()
  @IsIn(["pending", "open", "active", "closed", "converted", "pipeline", "all"])
  @ApiPropertyOptional({ description: '"active" = open and not on the pipeline' })
  status?: string;
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  @ApiPropertyOptional({ default: 1 })
  page = 1;
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @ApiPropertyOptional({ default: 50 })
  limit = 50;
}
export class ColdImport extends SalesRequest {
  @IsOptional()
  @IsIn(["true"])
  @ApiPropertyOptional({ description: "Leave the contacts unassigned" })
  unassigned?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() ownerId?: string;
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MaxLength(120)
  @ApiPropertyOptional({
    description: "Where this list came from; saved on every imported contact",
  })
  source?: string;
  @ValidateIf((o) => o.sheets === undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({
    description:
      "1-based index of the column with the name (single-sheet clients; use sheets instead)",
  })
  nameColumn?: number;
  @ValidateIf((o) => o.sheets === undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({
    description:
      "1-based index of the column with the phone number (single-sheet clients; use sheets instead)",
  })
  phoneColumn?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({
    description: "1-based index of an optional column with the project",
  })
  projectColumn?: number;
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  @ApiPropertyOptional({
    description:
      'JSON list of the sheets to import: [{"sheet":1,"nameColumn":1,"phoneColumn":2,"projectColumn":3}]. Sheet numbers come from POST cold-calls/columns.',
  })
  sheets?: string;
}
export class ColdPreview {
  @IsOptional()
  @IsIn(["true"])
  @ApiPropertyOptional({ description: "Leave the contacts unassigned" })
  unassigned?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() ownerId?: string;
  @ValidateIf((o) => o.sheets === undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({
    description:
      "1-based index of the column with the name (single-sheet clients; use sheets instead)",
  })
  nameColumn?: number;
  @ValidateIf((o) => o.sheets === undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({
    description:
      "1-based index of the column with the phone number (single-sheet clients; use sheets instead)",
  })
  phoneColumn?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({
    description: "1-based index of an optional column with the project",
  })
  projectColumn?: number;
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  @ApiPropertyOptional({
    description:
      'JSON list of the sheets to import: [{"sheet":1,"nameColumn":1,"phoneColumn":2,"projectColumn":3}]. Sheet numbers come from POST cold-calls/columns.',
  })
  sheets?: string;
}
/** Moves a cold call onto (or along) the Pipeline board as a given
 * brokerage stage -- it never becomes a tenant.leads row. */
export class ColdPipelineStatus extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty() version!: number;
  @IsIn(BROKERAGE_LEAD_STATUSES)
  @ApiProperty({ enum: BROKERAGE_LEAD_STATUSES })
  status!: string;
  /** Why it moves; required for Potential when the company asks for it. */
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @ApiPropertyOptional()
  comment?: string;
}
/** A request with nothing but its idempotency key. */
export class ColdVersionless extends SalesRequest {}
/** Only the settings sent change. */
export class ColdSettings extends SalesRequest {
  @IsOptional()
  @IsBoolean()
  @ApiPropertyOptional()
  potentialCommentRequired?: boolean;
  /** Team members pull batches from their Team Leader. */
  @IsOptional() @IsBoolean() @ApiPropertyOptional() pullEnabled?: boolean;
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  @ApiPropertyOptional()
  pullBatchSize?: number;
  @IsInt() @Min(0) @ApiProperty() version!: number;
}

export class ColdVersion extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty() version!: number;
}
export class ColdCallLog extends ColdVersion {
  @IsIn(CALL_OUTCOMES) @ApiProperty({ enum: CALL_OUTCOMES }) outcome!: string;
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @ApiPropertyOptional()
  notes?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
  @ApiPropertyOptional({
    description:
      "Local date and time in Africa/Cairo; callback requires a date",
  })
  followUpAt?: string | null;
}
export class ColdNote extends ColdVersion {
  @IsString() @MinLength(1) @MaxLength(2000) @ApiProperty() notes!: string;
}
export class ColdFollowUp extends ColdVersion {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
  @ApiPropertyOptional({
    nullable: true,
    description: "Cairo local time; null cancels the appointment",
  })
  followUpAt?: string | null;
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @ApiPropertyOptional()
  notes?: string;
}
export class ColdAssignItem {
  @IsUUID() @ApiProperty() id!: string;
  @IsInt() @Min(0) @ApiProperty() version!: number;
}
export class ColdAssignment extends SalesRequest {
  @IsUUID() @ApiProperty() ownerId!: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ColdAssignItem)
  @ApiProperty({ type: [ColdAssignItem], maxItems: 100 })
  items!: ColdAssignItem[];
}
export class ColdDistribution extends SalesRequest {
  @IsString() @MinLength(1) @MaxLength(120) @ApiProperty() source!: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() ownerId?: string;
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ description: "Hands the contacts to a team" })
  teamId?: string;
  /** For a team: `leader` gives everything to the team leader, `members`
   * splits the contacts evenly at random among the members without the leader,
   * `all` splits them among the members and the leader. */
  @IsOptional()
  @IsIn(["leader", "members", "all"])
  @ApiPropertyOptional({
    enum: ["leader", "members", "all"],
    default: "leader",
  })
  split?: "leader" | "members" | "all";
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  @ApiPropertyOptional({ default: 1 })
  days?: number;
  /** How many of the source's open, unassigned contacts to hand out, from the
   * oldest upload first. Omitted: all of them. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  @ApiPropertyOptional({
    description:
      "How many contacts to distribute (oldest first); all when omitted",
  })
  count?: number;
}
export class ColdRevoke extends SalesRequest {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ColdAssignItem)
  @ApiProperty({ type: [ColdAssignItem], maxItems: 100 })
  items!: ColdAssignItem[];
}
