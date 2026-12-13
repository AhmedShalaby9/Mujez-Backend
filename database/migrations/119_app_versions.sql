-- Mobile app versions per platform, set by the platform admin after each
-- release (TestFlight / Play builds bump only the build number):
--  min_build: older builds are blocked until they update (force update);
--  latest_build: older builds see a dismissible "new version" prompt.
-- 0 means no check. The app asks on launch and when it comes back.
CREATE TABLE platform.app_versions (
 platform text PRIMARY KEY CHECK (platform IN ('ios','android')),
 id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 min_build integer NOT NULL DEFAULT 0 CHECK (min_build >= 0),
 latest_build integer NOT NULL DEFAULT 0 CHECK (latest_build >= 0),
 update_url text CHECK (update_url IS NULL OR (update_url ~ '^https://' AND length(update_url) <= 500)),
 version integer NOT NULL DEFAULT 1,
 updated_by uuid,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK (latest_build >= min_build)
);
INSERT INTO platform.app_versions(platform) VALUES ('ios'),('android');
GRANT SELECT,UPDATE ON platform.app_versions TO mujez_platform;
