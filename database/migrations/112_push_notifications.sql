-- Push notifications to the mobile apps (Firebase Cloud Messaging).
-- 1) Devices register their FCM token per signed-in user.
-- 2) Every in-app notification is queued for push (pushed_at IS NULL); the
--    push worker sends the kinds meant for a phone and marks them done.
-- 3) Targeted notifications for the events people asked to be told about.
--    Nobody is notified about something they did themselves.

CREATE TABLE tenant.push_devices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id uuid NOT NULL REFERENCES platform.companies(id),
 user_id uuid NOT NULL,
 token text NOT NULL CHECK(length(token) BETWEEN 20 AND 4096),
 platform text NOT NULL CHECK(platform IN ('ios','android')),
 lang text NOT NULL DEFAULT 'en' CHECK(lang IN ('en','ar')),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(token),
 FOREIGN KEY(company_id,user_id) REFERENCES tenant.users(company_id,id) ON DELETE CASCADE
);
CREATE INDEX push_devices_user ON tenant.push_devices(company_id,user_id);
ALTER TABLE tenant.push_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.push_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.push_devices TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE,DELETE ON tenant.push_devices TO mujez_tenant;
-- A token moves with the phone: signing in as someone else (even in another
-- company) takes it over, so the old account stops getting pushes.
CREATE FUNCTION platform.claim_push_token(p_company uuid,p_user uuid,p_token text,p_platform text,p_lang text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 DELETE FROM tenant.push_devices WHERE token=p_token AND (company_id<>p_company OR user_id<>p_user);
 INSERT INTO tenant.push_devices(company_id,user_id,token,platform,lang) VALUES(p_company,p_user,p_token,p_platform,p_lang)
 ON CONFLICT(token) DO UPDATE SET platform=excluded.platform,lang=excluded.lang,last_seen_at=now();
END $$;
REVOKE ALL ON FUNCTION platform.claim_push_token(uuid,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.claim_push_token(uuid,uuid,text,text,text) TO mujez_tenant;

ALTER TABLE tenant.notifications ADD COLUMN pushed_at timestamptz;
-- Nothing already in the bell is pushed now.
UPDATE tenant.notifications SET pushed_at=now() WHERE pushed_at IS NULL;
CREATE INDEX notifications_push_queue ON tenant.notifications(company_id,created_at) WHERE pushed_at IS NULL;
-- Companies with notifications waiting to be pushed, for the push worker.
CREATE VIEW platform.push_pending_companies WITH(security_barrier=true) AS
SELECT DISTINCT n.company_id FROM tenant.notifications n WHERE n.pushed_at IS NULL;
GRANT SELECT ON platform.push_pending_companies TO mujez_platform;
-- Companies with a cold-call callback that came due in the last day.
CREATE VIEW platform.cold_callback_due_companies WITH(security_barrier=true) AS
SELECT DISTINCT cc.company_id FROM tenant.cold_calls cc
WHERE cc.follow_up_at<=now() AND cc.follow_up_at>now()-interval '1 day' AND cc.lead_id IS NULL AND cc.pipeline_status IS NULL;
GRANT SELECT ON platform.cold_callback_due_companies TO mujez_platform;

-- Users holding a role (by key), directly or as an additional role.
CREATE FUNCTION platform.users_with_roles(p_company uuid,p_keys text[]) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT DISTINCT u.id FROM tenant.users u
 JOIN tenant.roles r ON r.company_id=u.company_id
 WHERE u.company_id=p_company AND u.status='active' AND u.deleted_at IS NULL AND r.key=ANY(p_keys)
   AND (r.id=u.role_id OR EXISTS(SELECT 1 FROM tenant.user_additional_roles ar WHERE ar.company_id=u.company_id AND ar.user_id=u.id AND ar.role_id=r.id))
$$;
REVOKE ALL ON FUNCTION platform.users_with_roles(uuid,text[]) FROM PUBLIC;

-- One notification for one active user (skipped for the person who acted).
CREATE FUNCTION platform.notify_user(p_company uuid,p_user uuid,p_actor uuid,p_kind text,p_permission text,p_title text,p_route text,p_event uuid DEFAULT gen_random_uuid()) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 INSERT INTO tenant.notifications(company_id,user_id,event_id,kind,required_permission,title,route)
 SELECT p_company,u.id,p_event,p_kind,p_permission,left(p_title,300),p_route FROM tenant.users u
 WHERE u.company_id=p_company AND u.id=p_user AND p_user IS DISTINCT FROM p_actor AND u.status='active' AND u.deleted_at IS NULL
 ON CONFLICT DO NOTHING
$$;
REVOKE ALL ON FUNCTION platform.notify_user(uuid,uuid,uuid,text,text,text,text,uuid) FROM PUBLIC;

-- Tasks: the assignee, when someone else creates or reassigns the task.
CREATE FUNCTION platform.notify_task_assigned() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.assignee_id IS NULL OR (TG_OP='UPDATE' AND OLD.assignee_id IS NOT DISTINCT FROM NEW.assignee_id) THEN RETURN NULL; END IF;
 PERFORM platform.notify_user(NEW.company_id,NEW.assignee_id,
   CASE WHEN TG_OP='INSERT' THEN NEW.created_by ELSE coalesce(NEW.updated_by,NEW.created_by) END,
   'task.assigned','tasks.read','New task for you: '||coalesce(NEW.title->>'en',NEW.title->>'ar','')||coalesce(' · due '||NEW.due_date::text,''),'/company/tasks');
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_task_assigned() FROM PUBLIC;
CREATE TRIGGER task_assigned_notification AFTER INSERT OR UPDATE OF assignee_id ON tenant.tasks
 FOR EACH ROW EXECUTE FUNCTION platform.notify_task_assigned();

-- Leads: the owner, when someone else changes the lead status (from the
-- status activity, which names who changed it).
CREATE FUNCTION platform.notify_lead_status() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE l record; actor_name text;
BEGIN
 IF NEW.kind<>'lead.status_changed' OR NEW.details->>'to' IS NULL THEN RETURN NULL; END IF;
 SELECT owner_user_id,name INTO l FROM tenant.leads WHERE company_id=NEW.company_id AND id=NEW.lead_id;
 IF l.owner_user_id IS NULL THEN RETURN NULL; END IF;
 SELECT name INTO actor_name FROM tenant.users WHERE company_id=NEW.company_id AND id=NEW.actor_id;
 PERFORM platform.notify_user(NEW.company_id,l.owner_user_id,NEW.actor_id,'lead.status_changed_by_other','leads.read',
   'Your lead '||coalesce(l.name->>'en',l.name->>'ar','')||' is now '||initcap(replace(NEW.details->>'to','_',' '))||coalesce(' · by '||actor_name,''),
   '/company/leads?leadId='||NEW.lead_id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_lead_status() FROM PUBLIC;
CREATE TRIGGER lead_status_notification AFTER INSERT ON tenant.lead_activities
 FOR EACH ROW EXECUTE FUNCTION platform.notify_lead_status();

-- Leads: the owner, when someone else comments or logs activity on it
-- (written or voice).
CREATE FUNCTION platform.notify_lead_comment() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE l record; actor_name text;
BEGIN
 IF NEW.kind NOT IN ('lead.note_added','lead.call_logged','lead.whatsapp_logged','lead.viewing_logged','lead.email_logged') THEN RETURN NULL; END IF;
 SELECT owner_user_id,name INTO l FROM tenant.leads WHERE company_id=NEW.company_id AND id=NEW.lead_id;
 IF l.owner_user_id IS NULL THEN RETURN NULL; END IF;
 SELECT name INTO actor_name FROM tenant.users WHERE company_id=NEW.company_id AND id=NEW.actor_id;
 PERFORM platform.notify_user(NEW.company_id,l.owner_user_id,NEW.actor_id,'lead.commented','leads.read',
   coalesce(actor_name,'Someone')||CASE WHEN NEW.details ? 'voiceNoteId' THEN ' sent a voice comment on ' ELSE ' commented on ' END
   ||coalesce(l.name->>'en',l.name->>'ar','your lead')||coalesce(': '||left(NEW.details->>'note',120),''),
   '/company/leads?leadId='||NEW.lead_id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_lead_comment() FROM PUBLIC;
CREATE TRIGGER lead_comment_notification AFTER INSERT ON tenant.lead_activities
 FOR EACH ROW EXECUTE FUNCTION platform.notify_lead_comment();

-- Cold calls: the owner, when someone else comments on the contact.
CREATE FUNCTION platform.notify_cold_call_comment() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; actor_name text;
BEGIN
 IF NEW.kind<>'note' THEN RETURN NULL; END IF;
 SELECT owner_user_id,name INTO c FROM tenant.cold_calls WHERE company_id=NEW.company_id AND id=NEW.cold_call_id;
 IF c.owner_user_id IS NULL THEN RETURN NULL; END IF;
 SELECT name INTO actor_name FROM tenant.users WHERE company_id=NEW.company_id AND id=NEW.actor_id;
 PERFORM platform.notify_user(NEW.company_id,c.owner_user_id,NEW.actor_id,'cold_call.commented','leads.read',
   coalesce(actor_name,'Someone')||CASE WHEN NEW.details ? 'voiceNoteId' THEN ' sent a voice comment on ' ELSE ' commented on ' END
   ||c.name||coalesce(': '||left(NEW.notes,120),''),
   '/company/cold-calls');
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_cold_call_comment() FROM PUBLIC;
CREATE TRIGGER cold_call_comment_notification AFTER INSERT ON tenant.cold_call_activities
 FOR EACH ROW EXECUTE FUNCTION platform.notify_cold_call_comment();

-- Cold calls given to someone (distribution, assignment, a leader passing
-- them on, an import for someone): one notification per person and change,
-- not one per contact.
CREATE FUNCTION platform.notify_cold_calls_to(p_company uuid,p_owner uuid,p_count integer,p_source text,p_actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor_name text;
BEGIN
 SELECT name INTO actor_name FROM tenant.users WHERE company_id=p_company AND id=p_actor;
 PERFORM platform.notify_user(p_company,p_owner,p_actor,'cold_calls.assigned','leads.read',
   p_count||CASE WHEN p_count=1 THEN ' cold call' ELSE ' cold calls' END||' assigned to you'
     ||coalesce(' · '||nullif(p_source,''),'')||coalesce(' · by '||actor_name,''),
   '/company/cold-calls');
END $$;
REVOKE ALL ON FUNCTION platform.notify_cold_calls_to(uuid,uuid,integer,text,uuid) FROM PUBLIC;
CREATE FUNCTION platform.notify_cold_calls_assigned() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g record; actor uuid;
BEGIN
 FOR g IN
   SELECT n.company_id,n.owner_user_id AS owner,count(*)::int AS n,min(n.source) FILTER (WHERE n.source<>'') AS source
   FROM new_rows n JOIN old_rows o ON o.id=n.id
   WHERE n.owner_user_id IS NOT NULL AND o.owner_user_id IS DISTINCT FROM n.owner_user_id
   GROUP BY n.company_id,n.owner_user_id
 LOOP
   SELECT a.actor_id INTO actor FROM tenant.cold_call_activities a
     WHERE a.company_id=g.company_id AND a.kind='assigned' AND a.created_at=now() AND a.actor_id IS NOT NULL LIMIT 1;
   PERFORM platform.notify_cold_calls_to(g.company_id,g.owner,g.n,g.source,actor);
 END LOOP;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_cold_calls_assigned() FROM PUBLIC;
CREATE TRIGGER cold_calls_assigned_notification AFTER UPDATE ON tenant.cold_calls
 REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
 FOR EACH STATEMENT EXECUTE FUNCTION platform.notify_cold_calls_assigned();
CREATE FUNCTION platform.notify_cold_calls_imported() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g record;
BEGIN
 FOR g IN
   SELECT n.company_id,n.owner_user_id AS owner,count(*)::int AS n,min(n.source) FILTER (WHERE n.source<>'') AS source,min(n.created_by::text)::uuid AS creator
   FROM new_rows n WHERE n.owner_user_id IS NOT NULL
   GROUP BY n.company_id,n.owner_user_id
 LOOP
   PERFORM platform.notify_cold_calls_to(g.company_id,g.owner,g.n,g.source,g.creator);
 END LOOP;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_cold_calls_imported() FROM PUBLIC;
CREATE TRIGGER cold_calls_imported_notification AFTER INSERT ON tenant.cold_calls
 REFERENCING NEW TABLE AS new_rows
 FOR EACH STATEMENT EXECUTE FUNCTION platform.notify_cold_calls_imported();

-- Leave: the manager, then HR, when a request waits for them; the employee
-- when it is approved or rejected.
CREATE FUNCTION platform.notify_leave() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e record; manager uuid; who uuid; days text;
BEGIN
 IF TG_OP='UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NULL; END IF;
 SELECT x.name,x.user_id,x.manager_id INTO e FROM tenant.hr_employees x WHERE x.company_id=NEW.company_id AND x.id=NEW.employee_id;
 days:=NEW.start_date::text||CASE WHEN NEW.end_date<>NEW.start_date THEN ' → '||NEW.end_date::text ELSE '' END;
 IF NEW.status='pending_manager' THEN
   SELECT m.user_id INTO manager FROM tenant.hr_employees m WHERE m.company_id=NEW.company_id AND m.id=e.manager_id;
   PERFORM platform.notify_user(NEW.company_id,manager,NEW.requested_by,'leave.requested','leave.self',
     'Leave request from '||coalesce(e.name,'an employee')||' · '||days,'/company/leave-approvals');
 ELSIF NEW.status='pending_hr' THEN
   -- HR (who all hold the Employee role's leave.self) and the company admin.
   FOR who IN SELECT platform.users_with_roles(NEW.company_id,ARRAY['hr_manager','hr_officer']) LOOP
     PERFORM platform.notify_user(NEW.company_id,who,coalesce(NEW.manager_reviewed_by,NEW.requested_by),'leave.requested','hr.read',
       'Leave request from '||coalesce(e.name,'an employee')||' waiting for HR · '||days,'/company/hr/leave');
   END LOOP;
   FOR who IN SELECT platform.users_with_roles(NEW.company_id,ARRAY['company_owner']) LOOP
     PERFORM platform.notify_user(NEW.company_id,who,coalesce(NEW.manager_reviewed_by,NEW.requested_by),'leave.requested','workspace.view',
       'Leave request from '||coalesce(e.name,'an employee')||' waiting for HR · '||days,'/company/hr/leave');
   END LOOP;
 ELSIF NEW.status IN ('approved','rejected') THEN
   PERFORM platform.notify_user(NEW.company_id,e.user_id,coalesce(NEW.approved_by,NEW.manager_reviewed_by),'leave.decided','leave.self',
     'Your leave '||days||CASE WHEN NEW.status='approved' THEN ' was approved' ELSE ' was rejected' END,'/company/my-leave');
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_leave() FROM PUBLIC;
CREATE TRIGGER leave_notification AFTER INSERT OR UPDATE OF status ON tenant.leave_requests
 FOR EACH ROW EXECUTE FUNCTION platform.notify_leave();

-- Salary advances: HR when one is requested; the employee when it is decided.
CREATE FUNCTION platform.notify_advance() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e record; who uuid; amount text;
BEGIN
 IF TG_OP='UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NULL; END IF;
 SELECT x.name,x.user_id INTO e FROM tenant.hr_employees x WHERE x.company_id=NEW.company_id AND x.id=NEW.employee_id;
 amount:=to_char(NEW.amount_minor/100.0,'FM999,999,999,990')||' '||coalesce(NEW.currency,'EGP');
 IF NEW.status='pending' THEN
   FOR who IN SELECT platform.users_with_roles(NEW.company_id,ARRAY['hr_manager','hr_officer']) LOOP
     PERFORM platform.notify_user(NEW.company_id,who,NEW.requested_by,'advance.requested','hr.read',
       'Salary advance request from '||coalesce(e.name,'an employee')||' · '||amount,'/company/hr/salary-advances');
   END LOOP;
   FOR who IN SELECT platform.users_with_roles(NEW.company_id,ARRAY['company_owner']) LOOP
     PERFORM platform.notify_user(NEW.company_id,who,NEW.requested_by,'advance.requested','workspace.view',
       'Salary advance request from '||coalesce(e.name,'an employee')||' · '||amount,'/company/hr/salary-advances');
   END LOOP;
 ELSIF NEW.status IN ('approved','rejected') THEN
   PERFORM platform.notify_user(NEW.company_id,e.user_id,NEW.reviewed_by,'advance.decided','leave.self',
     'Your salary advance of '||amount||CASE WHEN NEW.status='approved' THEN ' was approved' ELSE ' was rejected' END,'/company/my-advances');
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION platform.notify_advance() FROM PUBLIC;
CREATE TRIGGER advance_notification AFTER INSERT OR UPDATE OF status ON tenant.salary_advances
 FOR EACH ROW EXECUTE FUNCTION platform.notify_advance();
