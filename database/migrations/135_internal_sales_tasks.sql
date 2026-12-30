-- Internal sales tasks (Mujez's own team; company tasks are untouched).
-- New permission sales.tasks: Super Admin always has it, and so does the Internal Sales role.
ALTER TABLE platform.roles DROP CONSTRAINT roles_permissions_check;
ALTER TABLE platform.roles ADD CONSTRAINT roles_permissions_check CHECK (permissions <@ ARRAY['co.view','co.create','co.suspend','plans','sub.manage','billing','features','usage','integrations','health','support','ann','ws.read','ws.manage','admins','audit','settings','sales.leads','sales.pipeline','sales.calendar','sales.tasks','sales.all']::text[]);
ALTER TABLE platform.roles DISABLE TRIGGER protect_super_admin;
UPDATE platform.roles SET permissions=permissions||ARRAY['sales.tasks'] WHERE key='super_admin' AND NOT 'sales.tasks'=ANY(permissions);
ALTER TABLE platform.roles ENABLE TRIGGER protect_super_admin;
UPDATE platform.roles SET permissions=permissions||ARRAY['sales.tasks'] WHERE key='internal_sales' AND NOT 'sales.tasks'=ANY(permissions);

CREATE SEQUENCE platform.sales_task_ref;
CREATE TABLE platform.sales_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE DEFAULT 'ST-' || lpad(nextval('platform.sales_task_ref')::text, 4, '0'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  lead_id uuid REFERENCES platform.sales_leads(id),
  assignee_user_id uuid REFERENCES platform.users(id),
  due_date date NOT NULL,
  priority text NOT NULL DEFAULT 'med' CHECK (priority IN ('high','med','low')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  cancel_reason text CHECK (length(cancel_reason) <= 500),
  completed_at timestamptz,
  completed_by uuid REFERENCES platform.users(id),
  created_by uuid REFERENCES platform.users(id),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_task_due ON platform.sales_tasks(status,due_date);
CREATE INDEX sales_task_assignee ON platform.sales_tasks(assignee_user_id,status,due_date);
CREATE INDEX sales_task_lead ON platform.sales_tasks(lead_id) WHERE lead_id IS NOT NULL;
CREATE TABLE platform.sales_task_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES platform.sales_tasks(id),
  kind text NOT NULL CHECK (kind IN ('created','updated','completed','reopened','cancelled')),
  note text CHECK (length(note) <= 500),
  actor_user_id uuid REFERENCES platform.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX sales_task_event_task ON platform.sales_task_events(task_id,created_at DESC);
-- Lead timeline also shows task created / done.
ALTER TABLE platform.sales_lead_events DROP CONSTRAINT sales_lead_events_kind_check;
ALTER TABLE platform.sales_lead_events ADD CONSTRAINT sales_lead_events_kind_check CHECK (kind IN ('created','comment','call','whatsapp','meeting','stage','assign','scheduled','task'));
GRANT SELECT,INSERT,UPDATE ON platform.sales_tasks TO mujez_platform;
GRANT SELECT,INSERT ON platform.sales_task_events TO mujez_platform;
GRANT USAGE ON SEQUENCE platform.sales_task_ref TO mujez_platform;
