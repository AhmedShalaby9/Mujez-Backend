-- Deleting a team member removes the person, never their work. The previous
-- version hard-deleted the user, which cascades to every row they own or
-- created (leads, deals, cold calls, finance, HR) and was refused by the
-- append-only audit log. Now:
--   * the login account goes (credentials, sessions, invitations cascade);
--   * the user is hidden (deleted_at, disabled) and the email is freed so the
--     same address can be invited again;
--   * their leads and cold calls return to the unassigned queue;
--   * they leave team leader / manager / director positions and their roles;
--   * everything else they did stays, with their name in the history.
CREATE OR REPLACE FUNCTION platform.delete_company_employee(
  p_company uuid, p_account uuid, p_actor uuid
) RETURNS TABLE(user_id uuid) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE v_user uuid; v_role text; v_leads integer; v_cold integer;
BEGIN
  SELECT a.user_id INTO v_user
  FROM platform.company_employee_accounts a
  WHERE a.id=p_account AND a.company_id=p_company
  FOR UPDATE;
  IF v_user IS NULL THEN RAISE EXCEPTION 'Team member not found' USING ERRCODE='P0002'; END IF;
  IF v_user=p_actor THEN RAISE EXCEPTION 'You cannot delete your own account' USING ERRCODE='42501'; END IF;
  SELECT r.key INTO v_role
  FROM tenant.users u JOIN tenant.roles r ON r.company_id=u.company_id AND r.id=u.role_id
  WHERE u.company_id=p_company AND u.id=v_user AND u.identity_pool='company_user'
  FOR UPDATE OF u;
  IF v_role IS NULL THEN RAISE EXCEPTION 'Team member not found' USING ERRCODE='P0002'; END IF;
  IF v_role IN ('company_owner','sales_admin','hr_manager','finance_manager') THEN
    RAISE EXCEPTION 'This account is protected and cannot be deleted' USING ERRCODE='42501';
  END IF;

  -- Their open work goes back to the unassigned queue.
  UPDATE tenant.leads SET owner_user_id=NULL,updated_at=now() WHERE company_id=p_company AND owner_user_id=v_user;
  GET DIAGNOSTICS v_leads = ROW_COUNT;
  UPDATE tenant.cold_calls SET owner_user_id=NULL,assignment_expires_at=NULL,version=version+1,updated_at=now() WHERE company_id=p_company AND owner_user_id=v_user;
  GET DIAGNOSTICS v_cold = ROW_COUNT;
  -- They no longer lead, manage or direct anyone.
  UPDATE tenant.teams SET lead_user_id=NULL WHERE company_id=p_company AND lead_user_id=v_user;
  UPDATE tenant.teams SET manager_user_id=NULL WHERE company_id=p_company AND manager_user_id=v_user;
  UPDATE tenant.users SET director_user_id=NULL WHERE company_id=p_company AND director_user_id=v_user;
  DELETE FROM tenant.user_additional_roles x WHERE x.company_id=p_company AND x.user_id=v_user;
  DELETE FROM tenant.routing_targets x WHERE x.company_id=p_company AND x.user_id=v_user;
  DELETE FROM tenant.push_devices x WHERE x.company_id=p_company AND x.user_id=v_user;

  -- The login goes; the person stays in the history, hidden everywhere else.
  DELETE FROM platform.company_employee_accounts WHERE id=p_account AND company_id=p_company;
  UPDATE tenant.users
     SET deleted_at=now(), status='disabled', team_id=NULL, director_user_id=NULL,
         email='deleted-'||id::text||'@deleted.invalid', updated_at=now(), updated_by=p_actor
   WHERE company_id=p_company AND id=v_user;

  INSERT INTO tenant.audit_logs(company_id,actor_user_id,action,resource_type,resource_id,after)
  VALUES(p_company,p_actor,'employee.deleted','user',v_user,
         jsonb_build_object('leadsUnassigned',v_leads,'coldCallsUnassigned',v_cold));
  user_id := v_user;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION platform.delete_company_employee(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.delete_company_employee(uuid,uuid,uuid) TO mujez_platform;
