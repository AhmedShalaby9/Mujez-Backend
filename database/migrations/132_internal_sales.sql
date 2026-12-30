-- Internal sales: Mujez's own prospects (companies we sell the CRM to), worked by
-- platform staff. Platform data, never inside a tenant.

-- New platform permissions. sales.all = every lead and the whole team's calendar;
-- without it a member works the leads assigned to them and the unassigned pool.
ALTER TABLE platform.roles DROP CONSTRAINT roles_permissions_check;
ALTER TABLE platform.roles ADD CONSTRAINT roles_permissions_check CHECK (permissions <@ ARRAY['co.view','co.create','co.suspend','plans','sub.manage','billing','features','usage','integrations','health','support','ann','ws.read','ws.manage','admins','audit','settings','sales.leads','sales.pipeline','sales.calendar','sales.all']::text[]);

-- Super Admin always holds every permission; its row is otherwise locked.
ALTER TABLE platform.roles DISABLE TRIGGER protect_super_admin;
UPDATE platform.roles SET permissions=permissions||ARRAY(SELECT p FROM unnest(ARRAY['sales.leads','sales.pipeline','sales.calendar','sales.all']) p WHERE p<>ALL(permissions)) WHERE key='super_admin';
ALTER TABLE platform.roles ENABLE TRIGGER protect_super_admin;

INSERT INTO platform.roles(key,name,description,permissions,system) VALUES
('internal_sales','{"en":"Internal Sales","ar":"المبيعات الداخلية"}','{"en":"Mujez sales team: leads, pipeline and calendar","ar":"فريق مبيعات موجز: العملاء والمراحل والتقويم"}',ARRAY['sales.leads','sales.pipeline','sales.calendar'],true)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE platform.sales_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  company_name text CHECK (length(company_name) <= 160),
  phone text CHECK (length(phone) <= 32),
  email text CHECK (length(email) <= 254),
  city text CHECK (length(city) <= 80),
  company_type text CHECK (company_type IN ('brokerage','office','developer','other')),
  team_size integer CHECK (team_size BETWEEN 0 AND 100000),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('campaign','website','referral','event','cold_outreach','manual')),
  campaign text CHECK (length(campaign) <= 120),
  stage text NOT NULL DEFAULT 'new' CHECK (stage IN ('new','contacted','demo_scheduled','demo_done','proposal','won','lost')),
  lost_reason text CHECK (length(lost_reason) <= 500),
  notes text CHECK (length(notes) <= 4000),
  owner_user_id uuid REFERENCES platform.users(id),
  demo_request_id uuid UNIQUE REFERENCES platform.demo_requests(id),
  created_by uuid REFERENCES platform.users(id),
  version integer NOT NULL DEFAULT 0,
  stage_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CHECK (phone IS NOT NULL OR email IS NOT NULL)
);
CREATE INDEX sales_lead_board ON platform.sales_leads(stage,updated_at DESC) WHERE archived_at IS NULL;
CREATE INDEX sales_lead_owner ON platform.sales_leads(owner_user_id) WHERE archived_at IS NULL;
CREATE INDEX sales_lead_phone ON platform.sales_leads(phone) WHERE archived_at IS NULL;

-- Calls, meetings and demos booked on a lead: the internal sales calendar.
CREATE TABLE platform.sales_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL REFERENCES platform.sales_leads(id),
  kind text NOT NULL CHECK (kind IN ('call','meeting','demo','follow_up')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  starts_at timestamptz NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 5 AND 480),
  notes text CHECK (length(notes) <= 2000),
  owner_user_id uuid NOT NULL REFERENCES platform.users(id),
  done_at timestamptz,
  cancelled_at timestamptz,
  created_by uuid REFERENCES platform.users(id),
  version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_activity_calendar ON platform.sales_activities(starts_at) WHERE cancelled_at IS NULL;
CREATE INDEX sales_activity_lead ON platform.sales_activities(lead_id,starts_at);

GRANT SELECT,INSERT,UPDATE ON platform.sales_leads, platform.sales_activities TO mujez_platform;
