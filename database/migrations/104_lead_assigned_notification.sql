-- Notify the person a lead is assigned to: on creation with an owner, manual
-- (re)assignment, bulk assignment, routing and SLA reassignment alike. Runs at
-- commit so the lead activity naming who assigned it already exists; nobody is
-- notified for assigning a lead to themselves.
CREATE FUNCTION platform.notify_lead_assigned() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid; actor_name text; office boolean; current_owner uuid;
BEGIN
 IF NEW.owner_user_id IS NULL OR (TG_OP='UPDATE' AND OLD.owner_user_id IS NOT DISTINCT FROM NEW.owner_user_id) THEN
  RETURN NULL;
 END IF;
 -- A later change in the same transaction wins; it fires its own trigger.
 SELECT owner_user_id INTO current_owner FROM tenant.leads WHERE company_id=NEW.company_id AND id=NEW.id;
 IF current_owner IS DISTINCT FROM NEW.owner_user_id THEN RETURN NULL; END IF;
 SELECT a.actor_id,u.name INTO actor,actor_name FROM tenant.lead_activities a
   LEFT JOIN tenant.users u ON u.company_id=a.company_id AND u.id=a.actor_id
   WHERE a.company_id=NEW.company_id AND a.lead_id=NEW.id AND a.created_at=now()
   ORDER BY a.created_at DESC LIMIT 1;
 IF actor IS NOT DISTINCT FROM NEW.owner_user_id THEN RETURN NULL; END IF;
 SELECT company_type='real_estate_office' INTO office FROM platform.companies WHERE id=NEW.company_id;
 INSERT INTO tenant.notifications(company_id,user_id,event_id,kind,required_permission,title,route)
 SELECT NEW.company_id,u.id,gen_random_uuid(),'lead.assigned','leads.read',
   CASE WHEN office THEN 'New client assigned to you: ' ELSE 'New lead assigned to you: ' END
   || coalesce(NEW.name->>'en',NEW.name->>'ar','')
   || coalesce(' · by ' || actor_name,''),
   CASE WHEN office THEN '/company/office/clients?clientId=' ELSE '/company/leads?leadId=' END || NEW.id
 FROM tenant.users u
 WHERE u.company_id=NEW.company_id AND u.id=NEW.owner_user_id AND u.status='active' AND u.deleted_at IS NULL;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_lead_assigned() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER lead_assigned_notification AFTER INSERT OR UPDATE OF owner_user_id ON tenant.leads
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION platform.notify_lead_assigned();
