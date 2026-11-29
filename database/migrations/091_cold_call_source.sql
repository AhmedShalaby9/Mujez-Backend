-- Where an imported list came from, typed by whoever uploads the file. Earlier
-- contacts have none.
ALTER TABLE tenant.cold_calls ADD COLUMN source text NOT NULL DEFAULT '' CHECK (length(source) <= 120);
CREATE INDEX cold_calls_source ON tenant.cold_calls(company_id,source) WHERE source <> '';
