import { Module } from "@nestjs/common";
import { SalesLeadsModule } from "../sales/leads/leads.module.js";
import { kimiChatClientProvider } from "../../infrastructure/ai/kimi-chat-client.js";
import { AiChatToolsService } from "./ai-chat-tools.service.js";
import { AiChatService } from "./ai-chat.service.js";
import { AiChatController } from "./ai-chat.controller.js";
import { GeminiTranscriptionClient } from "../../infrastructure/ai/gemini-transcription.client.js";
@Module({
  imports: [SalesLeadsModule],
  providers: [
    AiChatToolsService,
    AiChatService,
    kimiChatClientProvider,
    GeminiTranscriptionClient,
  ],
  controllers: [AiChatController],
})
export class AiChatModule {}
