import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
} from "class-validator";
import { ApiProperty } from "@nestjs/swagger";
import { SalesRequest } from "../sales/leads/leads.dto.js";
export class AiChatSend extends SalesRequest {
  @IsString()
  @Length(1, 4000)
  @ApiProperty()
  declare message: string;
}
export class AiChatTranscribe {
  @IsString()
  @Length(1, 100)
  mimeType!: string;
  @IsString()
  @Length(100, 15_000_000)
  audioBase64!: string;
}
export class AiChatUpdate {
  @IsOptional()
  @IsString()
  @Length(1, 120)
  @ApiProperty({ required: false })
  title?: string;
  @IsOptional()
  @IsBoolean()
  @ApiProperty({ required: false })
  pinned?: boolean;
}
export class AiChatDelete {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID("all", { each: true })
  @ApiProperty({ type: [String] })
  ids!: string[];
}
export class AiChatActionStatus {
  @IsIn(["done", "dismissed"])
  @ApiProperty({ enum: ["done", "dismissed"] })
  status!: "done" | "dismissed";
  @IsOptional()
  @IsUUID()
  @ApiProperty({ required: false })
  resultId?: string;
  @IsOptional()
  @IsString()
  @Length(1, 200)
  @ApiProperty({ required: false })
  resultLabel?: string;
}
