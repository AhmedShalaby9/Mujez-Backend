-- One-time links a company admin creates so an active team member can choose a
-- new password. Only a SHA-256 digest of the token is stored; a new link
-- revokes the member's earlier unused ones, and using one ends their sessions.
CREATE TABLE platform.company_employee_password_resets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 account_id uuid NOT NULL REFERENCES platform.company_employee_accounts(id),
 digest text NOT NULL UNIQUE,
 created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 used_at timestamptz,
 revoked_at timestamptz
);
CREATE INDEX company_employee_password_reset_account ON platform.company_employee_password_resets(account_id);
GRANT SELECT,INSERT,UPDATE ON platform.company_employee_password_resets TO mujez_platform;
