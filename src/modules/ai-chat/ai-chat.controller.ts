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
import {
  AiChatActionStatus,
  AiChatDelete,
  AiChatSend,
  AiChatTranscribe,
  AiChatUpdate,
} from "./ai-chat.dto.js";
@RequireAccess(["company_admin", "company_user"])
@Controller("api/v1/ai-chat")
export class AiChatController {
  constructor(private readonly s: AiChatService) {}
  @Get("conversations") list(@Req() r: AuthRequest) {
    return this.s.listConversations(r.principal);
  }
  @Get("usage") usage(@Req() r: AuthRequest) {
    return this.s.usage(r.principal);
  }
  @Post("transcribe") transcribe(
    @Req() r: AuthRequest,
    @Body() b: AiChatTranscribe,
  ) {
    return this.s.transcribe(r.principal, b);
  }
  @Post("conversations/delete") removeMany(
    @Req() r: AuthRequest,
    @Body() b: AiChatDelete,
  ) {
    return this.s.remove(r.principal, b.ids);
  }
  @Post("messages/:id/action") actionStatus(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: AiChatActionStatus,
  ) {
    return this.s.actionStatus(r.principal, id, b);
  }
  @Post("conversations/:id") update(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() b: AiChatUpdate,
  ) {
    return this.s.update(r.principal, id, b);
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
