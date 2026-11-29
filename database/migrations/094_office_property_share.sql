-- A secret per property for its public page (photos and description only).
ALTER TABLE tenant.office_properties ADD COLUMN share_token text;
