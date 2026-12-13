CREATE TABLE platform.meta_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES platform.companies(id) ON DELETE CASCADE,
  business_id text,
  page_id text NOT NULL,
  instagram_id text,
  ad_account_id text,
  page_access_token text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','error')),
  webhook_subscribed boolean NOT NULL DEFAULT false,
  last_sync_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(company_id, page_id),
  UNIQUE(page_id)
);
CREATE INDEX meta_connections_company ON platform.meta_connections(company_id);
CREATE TABLE platform.meta_lead_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES platform.meta_connections(id) ON DELETE CASCADE,
  leadgen_id text NOT NULL UNIQUE,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','failed')),
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX meta_lead_events_pending ON platform.meta_lead_events(status, received_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.meta_connections TO mujez_platform;
GRANT SELECT, INSERT, UPDATE ON platform.meta_lead_events TO mujez_platform;
INSERT INTO platform.integrations(key,name,category,enabled)
VALUES ('meta_lead_ads','{"en":"Meta Lead Ads","ar":"إعلانات Meta للعملاء المحتملين"}'::jsonb,'mkt',false)
ON CONFLICT (key) DO NOTHING;
