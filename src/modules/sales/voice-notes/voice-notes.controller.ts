import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBody, ApiConsumes } from "@nestjs/swagger";
import type { Response } from "express";
import { RequireAccess } from "../../../common/auth/access.js";
import type { AuthRequest } from "../../../common/auth/access.guard.js";
import { VoiceNoteInput } from "./voice-notes.dto.js";
import {
  VOICE_MAX_BYTES,
  VoiceNotesService,
  type VoiceFile,
} from "./voice-notes.service.js";

const upload = FileInterceptor("file", {
  limits: { fileSize: VOICE_MAX_BYTES, files: 1, fields: 4 },
});
const body = {
  schema: {
    type: "object",
    required: ["file", "requestId", "version"],
    properties: {
      file: { type: "string", format: "binary" },
      requestId: { type: "string", format: "uuid" },
      version: { type: "integer", minimum: 0 },
      durationMs: { type: "integer", minimum: 0 },
    },
  },
};
function send(res: Response, a: { mime: string; content: Buffer }) {
  res.setHeader("Content-Type", a.mime);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Cache-Control", "private, max-age=3600");
  return new StreamableFile(a.content);
}

/** Voice comments on leads and cold calls, and their recordings. */
@Controller("api/v1")
@RequireAccess(["company_admin", "company_user"], "leads.read")
export class VoiceNotesController {
  constructor(private readonly s: VoiceNotesService) {}

  @ApiConsumes("multipart/form-data")
  @ApiBody(body)
  @Post("leads/:id/voice-notes")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  @UseInterceptors(upload)
  lead(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @UploadedFile() f: VoiceFile,
    @Body() b: VoiceNoteInput,
  ) {
    return this.s.leadVoice(r.principal, id, b, f);
  }

  @Get("leads/:id/voice-notes/:voiceId/audio")
  async leadAudio(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("voiceId", ParseUUIDPipe) voiceId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return send(res, await this.s.audio(r.principal, "lead", id, voiceId));
  }

  @ApiConsumes("multipart/form-data")
  @ApiBody(body)
  @Post("cold-calls/:id/voice-notes")
  @RequireAccess(["company_admin", "company_user"], "leads.manage")
  @UseInterceptors(upload)
  coldCall(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @UploadedFile() f: VoiceFile,
    @Body() b: VoiceNoteInput,
  ) {
    return this.s.coldVoice(r.principal, id, b, f);
  }

  @Get("cold-calls/:id/voice-notes/:voiceId/audio")
  async coldAudio(
    @Req() r: AuthRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("voiceId", ParseUUIDPipe) voiceId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return send(res, await this.s.audio(r.principal, "cold_call", id, voiceId));
  }
}
