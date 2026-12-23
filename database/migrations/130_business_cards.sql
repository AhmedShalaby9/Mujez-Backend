-- Business cards: a public page per sales employee at /c/<slug>, the
-- company logo shown on it, what the employee chooses to show, and the
-- card's activity (views, saved contacts, WhatsApp, calls, call requests).

-- The company logo, set by Mujez admins. R2 (logo_key) or the database
-- where R2 is not configured (logo_content).
ALTER TABLE platform.companies
  ADD COLUMN logo_mime text CHECK(logo_mime IS NULL OR logo_mime IN ('image/jpeg','image/png','image/webp')),
  ADD COLUMN logo_key text,
  ADD COLUMN logo_content bytea,
  ADD COLUMN logo_updated_at timestamptz;

-- Card addresses are unique across companies, so the public page can find
-- the company from the address alone.
CREATE TABLE platform.business_card_links (
 slug text PRIMARY KEY CHECK(length(slug) BETWEEN 3 AND 60 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
 company_id uuid NOT NULL REFERENCES platform.companies(id) ON DELETE CASCADE,
 user_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(company_id,user_id),
 FOREIGN KEY(company_id,user_id) REFERENCES tenant.users(company_id,id) ON DELETE CASCADE
);
GRANT SELECT,INSERT ON platform.business_card_links TO mujez_platform;

CREATE TABLE tenant.business_cards (
 company_id uuid NOT NULL,
 user_id uuid NOT NULL,
 show_phone boolean NOT NULL DEFAULT true,
 show_whatsapp boolean NOT NULL DEFAULT true,
 show_email boolean NOT NULL DEFAULT true,
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,user_id),
 FOREIGN KEY(company_id,user_id) REFERENCES tenant.users(company_id,id) ON DELETE CASCADE
);
CREATE TABLE tenant.business_card_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL,
 user_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('view','save','whatsapp','call','request')),
 lead_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(company_id,user_id) REFERENCES tenant.users(company_id,id) ON DELETE CASCADE
);
CREATE INDEX business_card_events_user ON tenant.business_card_events(company_id,user_id,created_at);
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['business_cards','business_card_events'] LOOP
  EXECUTE format('ALTER TABLE tenant.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE tenant.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format($p$CREATE POLICY company_isolation ON tenant.%I TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid)$p$,t);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON tenant.business_cards TO mujez_tenant;
GRANT SELECT,INSERT ON tenant.business_card_events TO mujez_tenant;

-- New lead sources: a call request from a card page, and a card scanned in the app.
DO $$
DECLARE c record;
BEGIN
 FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='tenant.leads'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%walk_in%' LOOP
  EXECUTE format('ALTER TABLE tenant.leads DROP CONSTRAINT %I',c.conname);
 END LOOP;
END $$;
ALTER TABLE tenant.leads ADD CONSTRAINT leads_source_check CHECK(source IN ('manual','referral','website','phone','walk_in','social','other','business_card','qr_scan'));
