import { ApiProperty, PartialType } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsEmail,
  IsIn,
  IsInt,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
  IsBoolean,
  IsOptional,
  Matches,
  ValidateNested,
  IsUUID,
  IsISO31661Alpha2,
  ValidateIf,
} from "class-validator";
export class OwnerProfileInput {
  @IsString() @Length(2, 160) name!: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(100) title?: string;
  @IsOptional() @IsIn(["ar", "en"]) lang?: string;
}
export class CustomContractInput {
  @ApiProperty({
    description: "Total EGP price for the entire term, in minor units",
  })
  @IsString()
  @Matches(/^[1-9]\d{0,12}$/)
  amountMinor!: string;
  @ApiProperty({ required: false, minimum: 1, maximum: 120 })
  @IsOptional()
  @IsInt()
  @Min(1)
  durationMonths?: number;
  @ApiProperty({
    required: false,
    description:
      "Last access day in Africa/Cairo; choose this or durationMonths",
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endsOn?: string;
}
export class CompanyInput {
  @IsOptional()
  @ValidateNested()
  @Type(() => CustomContractInput)
  @ApiProperty({
    required: false,
    type: () => CustomContractInput,
    description:
      "Creation only: negotiated total price and duration; no public plan required",
  })
  customContract?: CustomContractInput;
  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  aiEnabled?: boolean;
  @IsOptional()
  @IsBoolean()
  @ApiProperty({
    required: false,
    default: false,
    description: "Enable the HR module for this company",
  })
  hrEnabled?: boolean;
  @IsOptional()
  @IsBoolean()
  @ApiProperty({
    required: false,
    default: false,
    description:
      "Enable Attendance on its own: every user checks in and out, the admin manages it",
  })
  attendanceEnabled?: boolean;
  @IsOptional()
  @IsBoolean()
  @ApiProperty({
    required: false,
    default: false,
    description:
      "Enable Finance accounting and payroll; CRM commissions remain independent",
  })
  financeEnabled?: boolean;
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  @ApiProperty({
    required: false,
    minimum: 1,
    maximum: 100000,
    default: 20,
    description:
      "Maximum active users (seats) allowed for this company; defaults to 20",
  })
  maxUsers?: number;
  @IsOptional() @IsUUID() planVersionId?: string;
  @IsOptional() @IsISO31661Alpha2() country?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsEmail() @MaxLength(254) companyEmail?: string;
  @IsOptional() @IsString() @MaxLength(80) taxNumber?: string;
  @IsOptional() @IsString() @MaxLength(80) crNumber?: string;
  @IsOptional()
  @ValidateNested()
  @Type(() => OwnerProfileInput)
  owner?: OwnerProfileInput;
  @IsOptional() @IsIn(["monthly", "annual"]) cycle?: string;
  @IsOptional() @IsIn(["card", "bank", "instapay"]) paymentMethod?: string;
  @IsOptional() @IsUUID() draftId?: string;
  @IsOptional() @IsInt() @Min(0) draftVersion?: number;
  @IsString()
  @Length(2, 160)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare nameEn: string;
  @IsString()
  @Length(2, 160)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare nameAr: string;
  @IsString()
  @Matches(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  @Length(2, 80)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare slug: string;
  @IsIn([
    "brokerage",
    "real_estate_office",
    "developer",
    "property_mgmt",
    "hybrid",
  ])
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare type: string;
  @IsString()
  @Length(1, 100)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare city: string;
  @IsEmail()
  @MaxLength(254)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare adminEmail: string;
  @IsString()
  @MaxLength(40)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare phone: string;
  @IsString()
  @MaxLength(250)
  @Matches(/^(https?:\/\/[^\s]+|[^\s:/]+\.[^\s/]+|)$/)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare website: string;
  @ValidateIf((o) => !o.customContract || o.plan !== undefined)
  @IsIn(["starter", "pro", "business", "enterprise", "custom"])
  @ApiProperty({ required: false })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare plan: string;
}
export class CompanyUpdate extends CompanyInput {
  @IsInt() @Min(0) @ApiProperty() declare version: number;
}
export class CompanyDraftInput extends PartialType(CompanyInput) {
  @IsOptional() @IsInt() @Min(0) version?: number;
}
export class ManagerInput {
  @IsInt() @Min(0) version!: number;
  @IsOptional() @IsUUID() managerId?: string | null;
}
export class UsersLimitInput {
  @IsInt() @Min(0) @ApiProperty() declare version: number;
  @IsInt()
  @Min(1)
  @Max(100000)
  @ApiProperty({ minimum: 1, maximum: 100000 })
  declare maxUsers: number;
}
export class StatusInput {
  @IsOptional()
  @IsIn(["non_payment", "security", "terms", "customer_request", "other"])
  reasonCode?: string;
  @IsOptional() @IsBoolean() acknowledged?: boolean;
  @IsIn(["suspend", "reactivate", "archive", "activate"])
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare action: string;
  @IsInt() @Min(0) @ApiProperty() declare version: number;
  @IsString()
  @Length(10, 500)
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare reason: string;
}
export class StepInput {
  @IsIn(["admin_contact", "inventory", "team", "lead_sources", "first_deal"])
  @ApiProperty()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  declare step: string;
  @IsBoolean() @ApiProperty() declare completed: boolean;
  @IsInt() @Min(0) @ApiProperty() declare version: number;
}

export class CompanyQuoteInput {
  @IsIn(["starter", "pro", "business", "enterprise"]) plan!: string;
  @IsIn(["monthly", "annual"]) cycle!: string;
}
