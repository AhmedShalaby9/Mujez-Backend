import { ApiPropertyOptional, ApiProperty } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  ValidateIf,
} from "class-validator";

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;

/** A staff member's own editable profile. */
export class ProfileUpdate {
  @Transform(trim)
  @IsString()
  @Length(2, 160)
  @ApiProperty()
  name!: string;
  /** Changing the login email needs `currentPassword`. */
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === "string" ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(254)
  @ApiPropertyOptional()
  email?: string;
  @IsOptional()
  @IsString()
  @MaxLength(256)
  @ApiPropertyOptional()
  currentPassword?: string;
  /** Empty or null clears it. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  @ApiPropertyOptional({ nullable: true })
  phone?: string | null;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @ApiPropertyOptional({ nullable: true, example: "1995-04-21" })
  birthDate?: string | null;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(["male", "female"])
  @ApiPropertyOptional({ nullable: true, enum: ["male", "female"] })
  gender?: "male" | "female" | null;
}
