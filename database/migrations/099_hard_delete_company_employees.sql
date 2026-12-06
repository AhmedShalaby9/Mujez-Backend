-- Team-member deletion is intentionally destructive.  Company admins use the
-- application confirmation dialog before calling this operation.  Cascading
-- the user-owned foreign keys ensures that CRM, office, HR and team
-- associations do not leave an orphaned account behind.
DO $$
DECLARE r record; definition text;
BEGIN
  FOR r IN
    SELECT c.oid, c.conrelid::regclass AS child, c.conname,
           pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.confrelid = 'tenant.users'::regclass
  LOOP
    definition := r.definition || CASE
      WHEN r.child IN ('tenant.users'::regclass, 'tenant.teams'::regclass) THEN ' ON DELETE SET NULL'
      ELSE ' ON DELETE CASCADE'
    END;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.child, r.conname);
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', r.child, r.conname, definition);
  END LOOP;
  FOR r IN
    SELECT c.conrelid::regclass AS child, c.conname,
           pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.confrelid = 'platform.company_employee_accounts'::regclass
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.child, r.conname);
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s ON DELETE CASCADE', r.child, r.conname, r.definition);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION platform.delete_company_employee(
  p_company uuid, p_account uuid, p_actor uuid
) RETURNS TABLE(user_id uuid) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE v_user uuid; v_role text;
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
  FOR UPDATE;
  IF v_role IS NULL THEN RAISE EXCEPTION 'Team member not found' USING ERRCODE='P0002'; END IF;
  IF v_role IN ('company_owner','sales_admin','hr_manager','finance_manager') THEN
    RAISE EXCEPTION 'This account is protected and cannot be deleted' USING ERRCODE='42501';
  END IF;
  DELETE FROM platform.company_employee_accounts WHERE id=p_account AND company_id=p_company;
  DELETE FROM tenant.users WHERE company_id=p_company AND id=v_user;
  user_id := v_user;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION platform.delete_company_employee(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.delete_company_employee(uuid,uuid,uuid) TO mujez_platform;
