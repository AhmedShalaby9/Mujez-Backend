import { StrongPassword } from "../../../common/validation/strong-password.js";
import { ASSIGNABLE_COMPANY_ROLES } from "../../../common/auth/company-roles.js";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsEmail,
  IsArray,
  IsUUID,
  IsInt,
  Min,
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from "class-validator";
const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;
export const TEAM_ROLES = ASSIGNABLE_COMPANY_ROLES;
export type TeamRole = (typeof TEAM_ROLES)[number];
/** Where an employee sits in the sales hierarchy. Each field applies to the
 * matching role; an omitted field is left as it is. */
export class SalesPlacement {
  /** Sales ranks: the team they belong to. */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ format: "uuid", nullable: true })
  declare teamId?: string | null;
  /** Team Leader: an existing team to lead. */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ format: "uuid" })
  declare leadsTeamId?: string;
  /** Team Leader: or the name of a new team to lead. */
  @IsOptional()
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(120)
  @ApiPropertyOptional({ minLength: 2, maxLength: 120 })
  declare newTeamName?: string;
  /** Sales Manager: every team they manage. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  @ApiPropertyOptional({ type: [String] })
  declare managedTeamIds?: string[];
  /** Sales Manager: the director they report to. */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ format: "uuid", nullable: true })
  declare directorUserId?: string | null;
  /** Sales Director: every manager under them. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  @ApiPropertyOptional({ type: [String] })
  declare managerUserIds?: string[];
}
export class TeamInvite {
  @IsOptional()
  @ValidateNested()
  @Type(() => SalesPlacement)
  @ApiPropertyOptional({ type: SalesPlacement })
  declare placement?: SalesPlacement;
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(120)
  declare name: string;
  @IsEmail()
  @Transform(trim)
  @MaxLength(254)
  declare email: string;
  @IsOptional()
  @IsIn(TEAM_ROLES)
  @ApiPropertyOptional({ type: String, enum: TEAM_ROLES })
  declare role?: TeamRole;
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(8)
  @ArrayUnique()
  @IsIn(TEAM_ROLES, { each: true })
  @ApiPropertyOptional({ type: [String], enum: TEAM_ROLES })
  declare roles?: TeamRole[];
  @IsOptional()
  @IsIn(["marketing", "sales", "hr", "finance"])
  @ApiPropertyOptional({
    type: String,
    enum: ["marketing", "sales", "hr", "finance"],
  })
  declare department?: "marketing" | "sales" | "hr" | "finance";
  @IsOptional()
  @Matches(/^[1-9]\d{0,14}$/)
  @ApiPropertyOptional({
    description:
      "Starting salary in EGP minor units; only applied when HR and Finance are both on and configured",
  })
  declare salaryMinor?: string;
}
export class TeamStatus {
  @IsIn(["disable", "enable"])
  @ApiProperty({ type: String, enum: ["disable", "enable"] })
  declare action: "disable" | "enable";
}
export class TeamActivate {
  @IsString() @Matches(/^[a-f0-9]{64}$/) declare token: string;
  @IsString() @StrongPassword() declare password: string;
}
export class TeamQuery {
  @IsOptional()
  @IsIn(["all", "invited", "active", "disabled"])
  @ApiPropertyOptional({ type: String })
  status?: string;
}

export class EmployeeRole {
  @IsIn(TEAM_ROLES) @ApiProperty({ enum: TEAM_ROLES }) declare role: TeamRole;
}
export class SalesTeamInput {
  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString()
  @Transform(trim)
  @MinLength(2)
  @MaxLength(120)
  declare name: string;
  @ApiProperty({ format: "uuid" }) @IsUUID() declare leadUserId: string;
  @ApiProperty({ type: [String], maxItems: 500 })
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  declare memberUserIds: string[];
  /** Brokerage only. Omit to keep the current manager; null removes it. */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ format: "uuid", nullable: true })
  declare managerUserId?: string | null;
}
export class SalesTeamUpdate extends SalesTeamInput {
  @ApiProperty({ type: Number, minimum: 0 })
  @IsInt()
  @Min(0)
  declare version: number;
}

export class EmployeeRoles {
  @IsOptional()
  @ValidateNested()
  @Type(() => SalesPlacement)
  @ApiPropertyOptional({ type: SalesPlacement })
  declare placement?: SalesPlacement;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(8)
  @ArrayUnique()
  @IsIn(TEAM_ROLES, { each: true })
  @ApiProperty({ type: [String], enum: TEAM_ROLES })
  declare roles: TeamRole[];
  @IsInt() @Min(0) @ApiProperty({ minimum: 0 }) declare version: number;
}
