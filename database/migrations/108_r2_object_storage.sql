-- Keep legacy bytes for existing files, while new uploads can live in R2.
ALTER TABLE tenant.documents ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE tenant.documents ALTER COLUMN content DROP NOT NULL;
ALTER TABLE tenant.documents DROP CONSTRAINT IF EXISTS documents_content_check;
ALTER TABLE tenant.documents ADD CONSTRAINT documents_content_or_storage_check CHECK (
  (content IS NOT NULL AND octet_length(content) > 0 AND octet_length(content) <= 5242880)
  OR storage_key IS NOT NULL
);

ALTER TABLE tenant.office_media ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE tenant.office_media ADD COLUMN IF NOT EXISTS size_bytes integer;
UPDATE tenant.office_media SET size_bytes=octet_length(bytes) WHERE size_bytes IS NULL;
ALTER TABLE tenant.office_media ALTER COLUMN bytes DROP NOT NULL;
ALTER TABLE tenant.office_media DROP CONSTRAINT IF EXISTS office_media_bytes_check;
ALTER TABLE tenant.office_media ADD CONSTRAINT office_media_bytes_or_storage_check CHECK (
  (bytes IS NOT NULL AND octet_length(bytes) > 0 AND octet_length(bytes) <= 5242880)
  OR storage_key IS NOT NULL
);
