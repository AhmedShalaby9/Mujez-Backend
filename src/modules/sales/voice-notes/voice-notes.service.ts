import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Principal } from "../../../common/auth/access.js";
import { DatabaseService } from "../../../infrastructure/database/database.service.js";
import { GeminiTranscriptionClient } from "../../../infrastructure/ai/gemini-transcription.client.js";
import { r2Storage } from "../../../infrastructure/storage/r2.storage.js";
import { SalesService, leadDto } from "../leads/sales.service.js";
import { ColdCallsService } from "../cold-calls/cold-calls.service.js";
import type { VoiceNoteInput } from "./voice-notes.dto.js";

export type VoiceFile = {
  buffer: Buffer;
  mimetype?: string;
  originalname?: string;
  size: number;
};
export const VOICE_MAX_BYTES = 5 * 1024 * 1024;
/** Saved as the comment's text when the recording could not be transcribed. */
export const VOICE_FALLBACK_TEXT = "Voice note";
const AUDIO = /^audio\/(webm|ogg|mp4|mpeg|wav|x-wav|x-m4a|m4a|aac)$/;
const BY_EXTENSION: Record<string, string> = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  webm: "audio/webm",
  ogg: "audio/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

type Prepared = {
  mime: string;
  buffer: Buffer;
  sha256: string;
  transcript: string | null;
  storageKey: string | null;
};

/** Voice comments on leads and cold calls: the audio is stored (R2, or the
 * database without R2), Gemini transcribes it, and the transcript becomes a
 * normal comment that points at the recording so it can be played back. */
/** Smaller than this is an empty recording. */
const VOICE_MIN_BYTES = 1024;
@Injectable()
export class VoiceNotesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
    private readonly cold: ColdCallsService,
    private readonly transcription: GeminiTranscriptionClient,
  ) {}

  /** Validates the audio, transcribes it and stores it before the database
   * write, so the slow calls never hold row locks. The storage key follows
   * the request id, so a retried request overwrites the same object. */
  private async prepare(
    p: Principal,
    requestId: string,
    file: VoiceFile | undefined,
  ): Promise<Prepared> {
    if (!file?.buffer?.length)
      throw new BadRequestException("Record a voice note first");
    // About 28 bytes is a file header with no sound (some iPhones recorded
    // nothing); a second of speech is several KB.
    if (file.buffer.length < VOICE_MIN_BYTES)
      throw new BadRequestException({
        code: "voice_empty",
        message:
          "The recording is empty: the microphone didn't capture any sound. Try again.",
      });
    if (file.buffer.length > VOICE_MAX_BYTES)
      throw new BadRequestException("Voice notes can be up to 5 MB");
    let mime = (file.mimetype ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (!AUDIO.test(mime))
      mime =
        BY_EXTENSION[
          (file.originalname ?? "").toLowerCase().split(".").pop() ?? ""
        ] ?? mime;
    if (!AUDIO.test(mime))
      throw new HttpException("Unsupported audio format", 415);
    let transcript: string | null = null;
    try {
      transcript =
        (
          await this.transcription.transcribe(
            mime,
            file.buffer.toString("base64"),
          )
        )
          .trim()
          .slice(0, 20000) || null;
    } catch {
      // The recording is still saved and playable without a transcript.
      transcript = null;
    }
    const storageKey = r2Storage.enabled
      ? `companies/${p.companyId}/voice-notes/${requestId}`
      : null;
    if (storageKey) await r2Storage.put(storageKey, file.buffer, mime);
    return {
      mime,
      buffer: file.buffer,
      sha256: createHash("sha256").update(file.buffer).digest("hex"),
      transcript,
      storageKey,
    };
  }

  private async insert(
    c: PoolClient,
    p: Principal,
    subject: "lead" | "cold_call",
    subjectId: string,
    v: Prepared,
    durationMs: number | undefined,
  ) {
    return (
      await c.query(
        "INSERT INTO tenant.voice_notes(company_id,subject_type,subject_id,mime_type,size_bytes,duration_ms,sha256,storage_key,content,transcript,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
        [
          p.companyId,
          subject,
          subjectId,
          v.mime,
          v.buffer.length,
          durationMs ?? null,
          v.sha256,
          v.storageKey,
          v.storageKey ? null : v.buffer,
          v.transcript,
          p.id,
        ],
      )
    ).rows[0].id as string;
  }

  private details(id: string, v: Prepared, durationMs?: number) {
    return {
      voiceNoteId: id,
      transcribed: !!v.transcript,
      durationMs: durationMs ?? null,
    };
  }

  async leadVoice(
    p: Principal,
    leadId: string,
    b: VoiceNoteInput,
    file: VoiceFile | undefined,
  ) {
    await this.sales.access(p, "leads.manage");
    const v = await this.prepare(p, b.requestId, file);
    return this.sales.write(
      p,
      "leads.manage",
      "lead.voice_note:" + leadId,
      { ...b, sha256: v.sha256 } as any,
      async (c) => {
        const l = await this.sales.row(c, p, leadId, true);
        this.sales.check(l, b.version);
        await c.query(
          "UPDATE tenant.leads SET version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
          [p.companyId, leadId],
        );
        const id = await this.insert(c, p, "lead", leadId, v, b.durationMs);
        await this.sales.event(c, p, leadId, "lead.note_added", {
          note: v.transcript ?? VOICE_FALLBACK_TEXT,
          kind: "note",
          outcome: null,
          ...this.details(id, v, b.durationMs),
        });
        return leadDto(await this.sales.row(c, p, leadId));
      },
    );
  }

  async coldVoice(
    p: Principal,
    coldId: string,
    b: VoiceNoteInput,
    file: VoiceFile | undefined,
  ) {
    await this.sales.access(p, "leads.manage");
    const v = await this.prepare(p, b.requestId, file);
    return this.sales.write(
      p,
      "leads.manage",
      "cold_call.voice_note:" + coldId,
      { ...b, sha256: v.sha256 } as any,
      async (c) => {
        const r = await this.cold.row(c, p, coldId, true);
        this.cold.check(r, b.version, true);
        await c.query(
          "UPDATE tenant.cold_calls SET version=version+1,updated_at=now() WHERE company_id=$1 AND id=$2",
          [p.companyId, coldId],
        );
        const id = await this.insert(
          c,
          p,
          "cold_call",
          coldId,
          v,
          b.durationMs,
        );
        await this.cold.activity(
          c,
          p,
          coldId,
          "note",
          v.transcript ?? VOICE_FALLBACK_TEXT,
          null,
          null,
          this.details(id, v, b.durationMs),
        );
        return { id: coldId, version: r.version + 1, voiceNoteId: id };
      },
    );
  }

  /** The recording, for anyone who can see the lead or cold call. */
  async audio(
    p: Principal,
    subject: "lead" | "cold_call",
    subjectId: string,
    voiceId: string,
  ) {
    await this.sales.access(p, "leads.read");
    return this.db.tenant(p.companyId!, async (c) => {
      if (subject === "lead") await this.sales.row(c, p, subjectId);
      else await this.cold.row(c, p, subjectId);
      const r = (
        await c.query(
          "SELECT mime_type,storage_key,content FROM tenant.voice_notes WHERE company_id=$1 AND id=$2 AND subject_type=$3 AND subject_id=$4",
          [p.companyId, voiceId, subject, subjectId],
        )
      ).rows[0];
      if (!r) throw new NotFoundException("Voice note not found");
      const content = r.storage_key
        ? await r2Storage.get(r.storage_key)
        : r.content;
      if (!content) throw new NotFoundException("Voice note audio not found");
      return { mime: r.mime_type as string, content: Buffer.from(content) };
    });
  }
}
