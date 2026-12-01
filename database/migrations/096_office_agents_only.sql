-- Real estate offices have two roles only: the office admin and sales agents.
-- Office team leads become sales agents; their clients and properties stay
-- with them. Office teams are no longer used and are left as history.
ALTER TABLE tenant.users NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.user_additional_roles NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.roles NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE office_lead_users ON COMMIT DROP AS
  SELECT u.company_id,u.id AS user_id,a.id AS agent_role_id,u.role_id=t.id AS primary_lead
  FROM tenant.users u
  JOIN platform.companies co ON co.id=u.company_id AND co.company_type='real_estate_office'
  JOIN tenant.roles t ON t.company_id=u.company_id AND t.key='team_lead'
  JOIN tenant.roles a ON a.company_id=u.company_id AND a.key='agent'
  WHERE u.role_id=t.id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles ar WHERE ar.company_id=u.company_id AND ar.user_id=u.id AND ar.role_id=t.id);
DELETE FROM tenant.user_additional_roles ar USING tenant.roles t, office_lead_users o
  WHERE ar.company_id=o.company_id AND ar.user_id=o.user_id AND t.company_id=ar.company_id AND t.id=ar.role_id AND t.key='team_lead';
UPDATE tenant.users u SET role_id=o.agent_role_id,updated_at=now()
  FROM office_lead_users o WHERE o.primary_lead AND u.company_id=o.company_id AND u.id=o.user_id;
-- Agent is now the primary role, so it must not also be an additional one.
DELETE FROM tenant.user_additional_roles ar USING office_lead_users o
  WHERE ar.company_id=o.company_id AND ar.user_id=o.user_id AND ar.role_id=o.agent_role_id;
UPDATE tenant.users u SET roles_version=roles_version+1,updated_at=now()
  FROM office_lead_users o WHERE u.company_id=o.company_id AND u.id=o.user_id;
ALTER TABLE tenant.users FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.user_additional_roles FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant.roles FORCE ROW LEVEL SECURITY;
