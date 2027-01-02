CREATE TABLE platform.cold_call_import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES platform.companies(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  actor_pool text NOT NULL CHECK (actor_pool IN ('company_admin', 'company_user')),
  request_id uuid NOT NULL,
  request_hash text NOT NULL,
  file_name text NOT NULL,
  file_bytes bytea CHECK (octet_length(file_bytes) <= 5242880),
  import_input jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_until timestamptz,
  result jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (company_id, request_id)
);
CREATE INDEX cold_call_import_jobs_queue ON platform.cold_call_import_jobs(available_at, created_at)
  WHERE status IN ('queued', 'processing');
CREATE INDEX cold_call_import_jobs_actor ON platform.cold_call_import_jobs(company_id, actor_id, created_at DESC);
CREATE INDEX cold_call_import_jobs_retention ON platform.cold_call_import_jobs(finished_at)
  WHERE finished_at IS NOT NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.cold_call_import_jobs TO mujez_platform;
