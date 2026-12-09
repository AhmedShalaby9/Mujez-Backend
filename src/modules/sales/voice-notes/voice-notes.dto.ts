import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, IsOptional, Max, Min } from "class-validator";
import { SalesRequest } from "../leads/leads.dto.js";

/** Multipart fields sent with a voice comment's audio `file`. */
export class VoiceNoteInput extends SalesRequest {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @ApiProperty({ type: Number, description: "Lead or cold call version" })
  declare version: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(600000)
  @ApiPropertyOptional({ type: Number, description: "Recording length" })
  durationMs?: number;
}
