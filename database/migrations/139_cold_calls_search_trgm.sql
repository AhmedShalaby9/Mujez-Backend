-- The Cold Calls list's search box matches name/phone/project with a plain
-- ILIKE '%term%', which can't use a normal (btree) index and only gets
-- slower as rows grow. pg_trgm breaks text into overlapping 3-character
-- chunks so a GIN index can find a substring match without scanning every
-- row in the company. Skip it quietly where the extension isn't available
-- (the lightweight Postgres the test suite runs against) rather than fail
-- the migration: the search still works, just without the index.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX cold_calls_name_trgm ON tenant.cold_calls USING gin (name gin_trgm_ops);
    CREATE INDEX cold_calls_phone_trgm ON tenant.cold_calls USING gin (phone gin_trgm_ops);
    CREATE INDEX cold_calls_project_trgm ON tenant.cold_calls USING gin (project gin_trgm_ops);
  END IF;
END $$;
