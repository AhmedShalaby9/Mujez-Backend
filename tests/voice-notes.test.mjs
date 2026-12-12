import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tenantHarness } from "./tenant-harness.mjs";
import { GeminiTranscriptionClient } from "../dist/infrastructure/ai/gemini-transcription.client.js";
let h, p, other, gemini, lead, cold;
const audio = Buffer.from("fake-m4a-audio-bytes-".repeat(60));
const voice = (
  path,
  fields,
  status = 201,
  file = audio,
  name = "note.m4a",
  type = "audio/mp4",
) => {
  let r = h
    .api()
    .post("/api/v1/" + path)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64));
  for (const [k, v] of Object.entries(fields)) r = r.field(k, String(v));
  if (file) r = r.attach("file", file, { filename: name, contentType: type });
  return r.expect(status);
};
const play = (path, status = 200) =>
  h
    .api()
    .get("/api/v1/" + path)
    .set("Origin", h.origin)
    .set("Cookie", "__Host-mujez_session=" + "a".repeat(64))
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    })
    .expect(status);
before(async () => {
  h = await tenantHarness();
  [p, other] = h.principals;
  p.company = { type: "brokerage" };
  // Every instance (voice notes and AI chat) uses the stubbed transcription.
  gemini = GeminiTranscriptionClient.prototype;
  gemini.transcribe = async () => "Client wants a three bedroom flat";
  lead = (
    await h.post("leads", {
      requestId: randomUUID(),
      name: "Voice Lead",
      phone: "+12025559001",
      segment: "res",
      want: "Apartment",
      source: "manual",
    })
  ).body;
  cold = (
    await h.db.query(
      "INSERT INTO tenant.cold_calls(company_id,name,phone,owner_user_id,created_by) VALUES($1,'Voice Contact','+12025559002',$2,$2) RETURNING id,version",
      [p.companyId, p.id],
    )
  ).rows[0];
});
after(() => h?.close());
afterEach(() => {
  h.state.principal = p;
  gemini.transcribe = async () => "Client wants a three bedroom flat";
});
test("a voice comment on a lead keeps the recording and saves its transcript as the comment", async () => {
  gemini.transcribe = async (mime, b64) => {
    assert.equal(mime, "audio/mp4");
    assert.equal(Buffer.from(b64, "base64").equals(audio), true);
    return "  Client wants a three bedroom flat  ";
  };
  const requestId = randomUUID();
  const saved = (
    await voice("leads/" + lead.id + "/voice-notes", {
      requestId,
      version: lead.version,
      durationMs: 4200,
    })
  ).body;
  assert.equal(saved.version, lead.version + 1);
  assert.equal(saved.lastComment, "Client wants a three bedroom flat");
  // A retried upload with the same request is not saved twice.
  await voice("leads/" + lead.id + "/voice-notes", {
    requestId,
    version: lead.version,
    durationMs: 4200,
  });
  const notes = (
    await h.db.query(
      "SELECT transcript,mime_type,duration_ms,storage_key,octet_length(content) AS n FROM tenant.voice_notes WHERE subject_type='lead' AND subject_id=$1",
      [lead.id],
    )
  ).rows;
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0], {
    transcript: "Client wants a three bedroom flat",
    mime_type: "audio/mp4",
    duration_ms: 4200,
    storage_key: null,
    n: audio.length,
  });
  const activity = (await h.get(`leads/${lead.id}/activities`)).body.items[0];
  assert.equal(activity.details.note, "Client wants a three bedroom flat");
  assert.equal(activity.details.transcribed, true);
  assert.equal(activity.details.durationMs, 4200);
  const res = await play(
    `leads/${lead.id}/voice-notes/${activity.details.voiceNoteId}/audio`,
  );
  assert.equal(res.headers["content-type"], "audio/mp4");
  assert.equal(res.body.equals(audio), true);
  lead = saved;
});
test("the recording is still saved and playable when it cannot be transcribed", async () => {
  gemini.transcribe = async () => {
    throw new Error("Gemini down");
  };
  const saved = (
    await voice("leads/" + lead.id + "/voice-notes", {
      requestId: randomUUID(),
      version: lead.version,
    })
  ).body;
  assert.equal(saved.lastComment, "Voice note");
  const activity = (await h.get(`leads/${lead.id}/activities`)).body.items[0];
  assert.equal(activity.details.transcribed, false);
  await play(
    `leads/${lead.id}/voice-notes/${activity.details.voiceNoteId}/audio`,
  );
  lead = saved;
});
test("a voice comment on a cold call appears in its history and plays back", async () => {
  const saved = (
    await voice(
      "cold-calls/" + cold.id + "/voice-notes",
      {
        requestId: randomUUID(),
        version: cold.version,
      },
      201,
      Buffer.from("webm-audio-".repeat(100)),
      "note.webm",
      "audio/webm;codecs=opus",
    )
  ).body;
  assert.equal(saved.version, cold.version + 1);
  const d = (await h.get("cold-calls/" + cold.id + "/history")).body;
  const note = d.history.find((x) => x.details?.voiceNoteId);
  assert.equal(note.kind, "note");
  assert.equal(note.notes, "Client wants a three bedroom flat");
  assert.equal(note.details.voiceNoteId, saved.voiceNoteId);
  const res = await play(
    `cold-calls/${cold.id}/voice-notes/${saved.voiceNoteId}/audio`,
  );
  assert.equal(res.headers["content-type"], "audio/webm");
  // The recording only plays under its own record.
  await play(`leads/${lead.id}/voice-notes/${saved.voiceNoteId}/audio`, 404);
  // Another company cannot reach it.
  h.state.principal = other;
  await play(
    `cold-calls/${cold.id}/voice-notes/${saved.voiceNoteId}/audio`,
    404,
  );
});
test("voice comments reject missing, oversized or non-audio files and stale versions", async () => {
  const path = "leads/" + lead.id + "/voice-notes";
  await voice(
    path,
    { requestId: randomUUID(), version: lead.version },
    400,
    null,
  );
  await voice(
    path,
    { requestId: randomUUID(), version: lead.version },
    415,
    Buffer.from("not audio at all".repeat(80)),
    "notes.txt",
    "text/plain",
  );
  // An empty recording (only the m4a header, as some iPhones produced).
  const empty = await voice(
    path,
    { requestId: randomUUID(), version: lead.version },
    400,
    Buffer.alloc(28, 1),
  );
  assert.equal(empty.body.code, "voice_empty");
  await voice(
    path,
    { requestId: randomUUID(), version: lead.version },
    413,
    Buffer.alloc(5 * 1024 * 1024 + 1, 1),
  );
  await voice(
    path,
    { requestId: randomUUID(), version: lead.version + 5 },
    409,
  );
});
