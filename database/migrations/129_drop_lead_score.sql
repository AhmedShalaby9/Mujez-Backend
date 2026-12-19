-- The lead score was removed from the product; nothing reads or writes it.
ALTER TABLE tenant.leads DROP COLUMN score;
