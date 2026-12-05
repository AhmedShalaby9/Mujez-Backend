-- Company creation no longer collects a company email, phone, website, tax
-- registration or commercial registration number. Issued invoices keep their
-- own company snapshot, so past invoices are unchanged.
ALTER TABLE platform.companies
 DROP COLUMN company_email,
 DROP COLUMN phone,
 DROP COLUMN website,
 DROP COLUMN tax_number,
 DROP COLUMN cr_number;
