-- Each staff member's own profile: birth date, gender and a profile photo.
-- The photo lives in Cloudflare R2 (storage_key), or in the database where
-- R2 is not configured (content).
ALTER TABLE tenant.users ADD COLUMN birth_date date CHECK(birth_date IS NULL OR birth_date BETWEEN '1900-01-01' AND '2100-01-01');
ALTER TABLE tenant.users ADD COLUMN gender text CHECK(gender IS NULL OR gender IN ('male','female'));
CREATE TABLE tenant.user_avatars (
 company_id uuid NOT NULL,
 user_id uuid NOT NULL,
 mime_type text NOT NULL CHECK(mime_type IN ('image/jpeg','image/png','image/webp')),
 size_bytes integer NOT NULL CHECK(size_bytes BETWEEN 1 AND 20971520),
 storage_key text,
 content bytea,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,user_id),
 FOREIGN KEY(company_id,user_id) REFERENCES tenant.users(company_id,id) ON DELETE CASCADE,
 CHECK(content IS NOT NULL OR storage_key IS NOT NULL)
);
ALTER TABLE tenant.user_avatars ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.user_avatars FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.user_avatars TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE,DELETE ON tenant.user_avatars TO mujez_tenant;
