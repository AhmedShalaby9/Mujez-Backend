import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Min,
  Max,
  ValidateIf,
} from "class-validator";
import { Type } from "class-transformer";
import { SalesRequest } from "../leads/leads.dto.js";

export class DealDocumentInput {
  @IsIn(["eoi", "reservation", "contract", "id_copy", "other"]) kind!: string;
  @IsString() @Length(1, 180) fileName!: string;
  @IsString() @Length(1, 100) mimeType!: string;
  @IsString() data!: string;
}
export class DealDocumentDelete {
  @IsInt() @Min(0) version!: number;
  /** The dashboard sends one with every write; the app doesn't. Both are fine. */
  @IsOptional() @IsUUID() @ApiPropertyOptional() requestId?: string;
}
export class DealInput extends SalesRequest {
  /** The client's lead. Not sent when the deal starts from a cold call. */
  @ValidateIf((o: DealInput) => !o.coldCallId)
  @IsUUID()
  @ApiPropertyOptional()
  leadId!: string;
  /** A cold call on the Pipeline: saving the deal turns it into a lead first,
   * silently, and the deal is linked to that lead. Send this or `leadId`. */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional()
  coldCallId?: string;
  @IsOptional() @IsUUID() @ApiPropertyOptional() agentId?: string;
  @IsString() @Length(2, 200) @ApiProperty() clientName!: string;
  @Matches(/^\+[1-9][0-9]{1,19}$/) @ApiProperty() clientPhone!: string;
  @IsIn(["primary", "resale"]) @ApiProperty() sellingType!: string;
  @IsIn(["eoi", "reservation", "contracted", "cancelled"])
  @ApiProperty()
  status!: string;
  @IsUUID() @ApiProperty() developerId!: string;
  @IsUUID() @ApiProperty() projectId!: string;
  @Matches(/^[1-9]\d{0,14}$/)
  @ApiProperty({
    description:
      "Total unit sale price in EGP minor units; the basis for the developer claim and sales commissions",
  })
  unitValueMinor!: string;
  @IsObject() @ApiProperty() details!: Record<string, unknown>;
  @IsArray() @ApiProperty() documents!: DealDocumentInput[];
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  @ApiPropertyOptional({
    description:
      "The developer's commission in basis points (2.5% = 250). Required to approve a contract; only the company admin or a Sales Admin sets it.",
  })
  developerCommissionBps?: number;
}
export class DealUpdate extends DealInput {
  @IsInt() @Min(0) @ApiProperty() version!: number;
  @IsOptional()
  @IsArray()
  @ApiPropertyOptional()
  declare documents: DealDocumentInput[];
}
export class DealDecision extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty() version!: number;
  @IsIn(["approved", "rejected"]) @ApiProperty() decision!:
    "approved" | "rejected";
  /** Only for a rejection; ignored (not validated) when approving. */
  @ValidateIf((o: DealDecision) => o.decision === "rejected")
  @IsString()
  @Length(3, 500)
  @ApiPropertyOptional()
  reason?: string;
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  @ApiPropertyOptional({
    description:
      "The developer's commission in basis points (2.5% = 250). Required to approve a contract; only the company admin or a Sales Admin sets it.",
  })
  developerCommissionBps?: number;
}
export class DealListQuery {
  @IsOptional()
  @IsIn(["eoi", "reservation", "contracted", "cancelled"])
  status?: string;
  /** Several statuses, comma separated, e.g. "reservation,contracted". */
  @IsOptional()
  @Matches(
    /^(eoi|reservation|contracted|cancelled)(,(eoi|reservation|contracted|cancelled))*$/,
  )
  statuses?: string;
  /** Created in this Cairo month, this year or last year. */
  @IsOptional() @IsIn(["month", "year", "last_year"]) period?: string;
  /** Only deals where the signed-in person is the agent. */
  @IsOptional() @IsIn(["true"]) mine?: string;
  @IsOptional() @IsIn(["pending", "approved", "rejected"]) approval?: string;
  @IsOptional() @IsString() @Length(1, 100) search?: string;
  @IsOptional() @IsUUID() agentId?: string;
  @IsOptional() @IsUUID() leadId?: string;
  /** Only deals that have been approved as contracted at least once. */
  @IsOptional() @IsIn(["true"]) contracts?: string;
  /** First contract approval date range, inclusive, as Africa/Cairo days. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  contractedFrom?: string;
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  contractedTo?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page: number = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit: number =
    30;
}
export class DeveloperInput extends SalesRequest {
  @IsString() @Length(2, 160) @ApiProperty() name!: string;
}
export class DeveloperUpdate extends DeveloperInput {
  @IsInt() @Min(0) @ApiProperty() version!: number;
}
export class DeveloperArchive extends SalesRequest {
  @IsInt() @Min(0) @ApiProperty() version!: number;
}
export class BrokerageProjectInput extends SalesRequest {
  @IsUUID() @ApiProperty() developerId!: string;
  @IsString() @Length(2, 80) @ApiProperty() code!: string;
  @IsString() @Length(2, 160) @ApiProperty() name!: string;
  @IsString() @Length(2, 160) @ApiProperty() location!: string;
  @IsIn(["res", "com"]) @ApiProperty() segment!: "res" | "com";
}
