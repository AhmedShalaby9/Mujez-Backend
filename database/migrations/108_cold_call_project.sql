-- Optional project a cold-call contact asked about, read from an import
-- column. Free text (not tenant.projects): lists come from outside sources.
ALTER TABLE tenant.cold_calls ADD COLUMN project text NOT NULL DEFAULT '' CHECK (length(project) <= 160);
