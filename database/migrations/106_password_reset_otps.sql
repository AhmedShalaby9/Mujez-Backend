CREATE TABLE platform.password_reset_otps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  digest text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX password_reset_otps_email_idx ON platform.password_reset_otps(email, created_at DESC);
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.password_reset_otps TO mujez_platform;
