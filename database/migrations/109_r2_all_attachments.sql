-- Store every remaining attachment in Cloudflare R2. Existing blobs are
-- migrated by scripts/migrate-r2-files.mjs during deployment.
ALTER TABLE tenant.hr_documents ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE tenant.hr_documents ALTER COLUMN content DROP NOT NULL;
ALTER TABLE tenant.leave_attachments ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE tenant.leave_attachments ALTER COLUMN content DROP NOT NULL;
ALTER TABLE tenant.fin_attachments ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE tenant.fin_attachments ALTER COLUMN content DROP NOT NULL;
ALTER TABLE tenant.brokerage_deal_documents ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE tenant.brokerage_deal_documents ADD COLUMN IF NOT EXISTS size_bytes integer;
ALTER TABLE tenant.brokerage_deal_documents ALTER COLUMN content DROP NOT NULL;
UPDATE tenant.brokerage_deal_documents SET size_bytes=octet_length(content) WHERE size_bytes IS NULL AND content IS NOT NULL;
ALTER TABLE tenant.brokerage_deal_documents ADD CONSTRAINT brokerage_deal_documents_content_source CHECK (content IS NOT NULL OR storage_key IS NOT NULL);
