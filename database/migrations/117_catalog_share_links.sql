-- Public links to a catalog developer, compound or unit, for sending to a
-- client (WhatsApp). One link per person, record and language. The page shows
-- the public details only (never the seller, references or preferences), and
-- stops working when the record is archived or the company is no longer active.
CREATE TABLE platform.catalog_shares (
 token text PRIMARY KEY CHECK (token ~ '^[A-Za-z0-9_-]{22,64}$'),
 item_id uuid NOT NULL REFERENCES platform.catalog_items(id),
 company_id uuid REFERENCES platform.companies(id),
 created_by uuid NOT NULL,
 lang text NOT NULL DEFAULT 'ar' CHECK (lang IN ('ar','en')),
 opens integer NOT NULL DEFAULT 0,
 last_opened_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (created_by, item_id, lang)
);
CREATE INDEX catalog_shares_item ON platform.catalog_shares(item_id);
GRANT SELECT,INSERT,UPDATE ON platform.catalog_shares TO mujez_platform;
