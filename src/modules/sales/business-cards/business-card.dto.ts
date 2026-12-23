import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsBoolean, IsOptional, IsString, MaxLength } from "class-validator";

export class BusinessCardChoice {
  @IsOptional() @IsBoolean() @ApiPropertyOptional() showPhone?: boolean;
  @IsOptional() @IsBoolean() @ApiPropertyOptional() showWhatsapp?: boolean;
  @IsOptional() @IsBoolean() @ApiPropertyOptional() showEmail?: boolean;
}

/** The card page's "Request a call" form (form-encoded). */
export class CardRequestForm {
  @IsOptional() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(800) interest?: string;
  /** Hidden from people; bots fill it in. */
  @IsOptional() @IsString() @MaxLength(400) website?: string;
}
