import { IsString, Length } from "class-validator";
import { ApiProperty } from "@nestjs/swagger";
import { SalesRequest } from "../sales/leads/leads.dto.js";
export class AiChatSend extends SalesRequest {
  @IsString()
  @Length(1, 4000)
  @ApiProperty()
  declare message: string;
}
