import { ColdCallsService } from "../cold-calls/cold-calls.service.js";
import { ColdImportQueue } from "../cold-calls/cold-import-queue.service.js";
import { ColdCallsController } from "../cold-calls/cold-calls.controller.js";
import { Module } from "@nestjs/common";
import { SalesService } from "./sales.service.js";
import { LeadsController } from "./leads.controller.js";
import { GeminiTranscriptionClient } from "../../../infrastructure/ai/gemini-transcription.client.js";
import { VoiceNotesService } from "../voice-notes/voice-notes.service.js";
import { VoiceNotesController } from "../voice-notes/voice-notes.controller.js";
@Module({
  providers: [
    SalesService,
    ColdCallsService,
    ColdImportQueue,
    VoiceNotesService,
    GeminiTranscriptionClient,
  ],
  controllers: [LeadsController, ColdCallsController, VoiceNotesController],
  exports: [SalesService, ColdCallsService],
})
export class SalesLeadsModule {}
