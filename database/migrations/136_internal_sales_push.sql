-- Push notifications for Mujez's own sales team (platform accounts).
-- Same idea as tenant.push_devices / tenant.notifications, on the platform side.

CREATE TABLE platform.sales_push_devices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
 token text NOT NULL UNIQUE CHECK(length(token) BETWEEN 20 AND 4096),
 platform text NOT NULL CHECK(platform IN ('ios','android')),
 lang text NOT NULL DEFAULT 'en' CHECK(lang IN ('en','ar')),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_push_devices_user ON platform.sales_push_devices(user_id);
GRANT SELECT,INSERT,UPDATE,DELETE ON platform.sales_push_devices TO mujez_platform;

CREATE TABLE platform.sales_notifications (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES platform.users(id) ON DELETE CASCADE,
 event_id uuid NOT NULL DEFAULT gen_random_uuid(),
 kind text NOT NULL CHECK(length(kind) BETWEEN 1 AND 60),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 300),
 route text NOT NULL DEFAULT '/admin/sales-leads' CHECK(length(route) <= 300),
 created_at timestamptz NOT NULL DEFAULT now(),
 pushed_at timestamptz,
 UNIQUE(user_id,event_id)
);
CREATE INDEX sales_notifications_push_queue ON platform.sales_notifications(created_at) WHERE pushed_at IS NULL;
GRANT SELECT,INSERT,UPDATE ON platform.sales_notifications TO mujez_platform;

-- A token moves with the phone: a company account signing in on it takes it
-- over from a sales account, and the other way round.
CREATE FUNCTION platform.claim_sales_push_token(p_user uuid,p_token text,p_platform text,p_lang text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM tenant.push_devices WHERE token=p_token;
 DELETE FROM platform.sales_push_devices WHERE token=p_token AND user_id<>p_user;
 INSERT INTO platform.sales_push_devices(user_id,token,platform,lang) VALUES(p_user,p_token,p_platform,p_lang)
 ON CONFLICT(token) DO UPDATE SET platform=excluded.platform,lang=excluded.lang,last_seen_at=now();
END $$;
REVOKE ALL ON FUNCTION platform.claim_sales_push_token(uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.claim_sales_push_token(uuid,text,text,text) TO mujez_platform;

CREATE OR REPLACE FUNCTION platform.claim_push_token(p_company uuid,p_user uuid,p_token text,p_platform text,p_lang text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM platform.sales_push_devices WHERE token=p_token;
 DELETE FROM tenant.push_devices WHERE token=p_token AND (company_id<>p_company OR user_id<>p_user);
 INSERT INTO tenant.push_devices(company_id,user_id,token,platform,lang) VALUES(p_company,p_user,p_token,p_platform,p_lang)
 ON CONFLICT(token) DO UPDATE SET platform=excluded.platform,lang=excluded.lang,last_seen_at=now();
END $$;

-- "What do they need?" when the lead wants something other than a real estate CRM
-- (e.g. "a medical clinic system"), or their company type is Other.
ALTER TABLE platform.sales_leads ADD COLUMN other_need text CHECK (length(other_need) <= 300);
