-- Brokerage sales hierarchy: a team may have a Sales Manager, and a Sales
-- Manager may report to a Sales Director. The Head of Sales is above all.
ALTER TABLE tenant.teams ADD COLUMN manager_user_id uuid;
ALTER TABLE tenant.teams ADD CONSTRAINT teams_manager_fk
 FOREIGN KEY(company_id,manager_user_id) REFERENCES tenant.users(company_id,id);
CREATE INDEX tenant_teams_manager ON tenant.teams(company_id,manager_user_id);
ALTER TABLE tenant.users ADD COLUMN director_user_id uuid;
ALTER TABLE tenant.users ADD CONSTRAINT users_director_fk
 FOREIGN KEY(company_id,director_user_id) REFERENCES tenant.users(company_id,id);
CREATE INDEX tenant_users_director ON tenant.users(company_id,director_user_id);
