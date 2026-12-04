import { Module } from "@nestjs/common";
import { SalesLeadsModule } from "../sales/leads/leads.module.js";
import { anthropicClientProvider } from "../../infrastructure/ai/anthropic-client.js";
import { AiChatToolsService } from "./ai-chat-tools.service.js";
import { AiChatService } from "./ai-chat.service.js";
import { AiChatController } from "./ai-chat.controller.js";
@Module({
  imports: [SalesLeadsModule],
  providers: [AiChatToolsService, AiChatService, anthropicClientProvider],
  controllers: [AiChatController],
})
export class AiChatModule {}
