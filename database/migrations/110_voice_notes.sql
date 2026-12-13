-- Voice comments on leads and cold calls. The recording is kept in Cloudflare
-- R2 (storage_key), or in the database where R2 is not configured (content);
-- its Gemini transcript is also saved as the comment's text.
CREATE TABLE tenant.voice_notes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES platform.companies(id),
 subject_type text NOT NULL CHECK(subject_type IN ('lead','cold_call')),
 subject_id uuid NOT NULL,
 mime_type text NOT NULL,
 size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880),
 duration_ms integer CHECK(duration_ms IS NULL OR duration_ms BETWEEN 0 AND 600000),
 sha256 text NOT NULL,
 storage_key text,
 content bytea,
 transcript text CHECK(transcript IS NULL OR length(transcript) <= 20000),
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(company_id,id),
 FOREIGN KEY(company_id,created_by) REFERENCES tenant.users(company_id,id),
 CHECK(content IS NOT NULL OR storage_key IS NOT NULL)
);
CREATE INDEX voice_notes_subject ON tenant.voice_notes(company_id,subject_type,subject_id,created_at DESC);
ALTER TABLE tenant.voice_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.voice_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.voice_notes TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT ON tenant.voice_notes TO mujez_tenant;
