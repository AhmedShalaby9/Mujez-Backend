-- A second number for a lead (e.g. the office line, or the manager's mobile), with a name for it.
ALTER TABLE platform.sales_leads
  ADD COLUMN second_phone text CHECK (length(second_phone) <= 32),
  ADD COLUMN second_phone_label text CHECK (length(second_phone_label) <= 60);
