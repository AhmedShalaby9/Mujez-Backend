import {
  Controller,
  Get,
  Post,
  Body,
  Req,
  Param,
  ParseUUIDPipe,
} from "@nestjs/common";
import { RequireAccess } from "../../common/auth/access.js";
import type { AuthRequest } from "../../common/auth/access.guard.js";
import { AiChatService } from "./ai-chat.service.js";
import { AiChatSend } from "./ai-chat.dto.js";
@RequireAccess(["company_admin"], "reports.read")
@Controller("api/v1/ai-chat")
export class AiChatController {
  constructor(private readonly s: AiChatService) {}
  @Get("conversations") list(@Req() r: AuthRequest) {
    return this.s.listConversations(r.principal);
  }
  @Get("conversations/:id") detail(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    return this.s.getConversation(r.principal, id);
  }
  @Post("conversations") create(@Req() r: AuthRequest, @Body() b: AiChatSend) {
    return this.s.createConversation(r.principal, b);
  }
  @Post("conversations/:id/messages") send(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: AiChatSend,
  ) {
    return this.s.send(r.principal, id, b);
  }
}
