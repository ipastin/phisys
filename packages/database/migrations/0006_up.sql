BEGIN;

DO $$
DECLARE
  analytics_role name;
  verifier_role name;
  audit_reader name;
  change record;
BEGIN
  SELECT roles[1] INTO STRICT analytics_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'fact'
      AND policyname = 'person_scope_analytics' AND cmd = 'SELECT' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_analytics', 'myphisys_analytics');

  SELECT roles[1] INTO STRICT verifier_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'sleep_verification_event'
      AND policyname = 'person_scope_sleep_verifier' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_sleep_verifier', 'myphisys_sleep_verifier');

  SELECT roles[1] INTO STRICT audit_reader
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'sleep_verification_event'
      AND policyname = 'person_scope_analytics' AND cmd = 'SELECT' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_analytics', 'myphisys_analytics');

  -- 0004 owns these direct column grants. Inherited privileges can hide a missing direct grant.
  FOR change IN
    SELECT p.table_name, p.privilege, a.attname, r.rolname, r.rolname = p.bound_role AS should_grant
    FROM (VALUES
      ('health.fact', 'SELECT', 'analytics', analytics_role, ARRAY['verification_revision']),
      ('health.sleep_verification_event', 'SELECT', 'analytics', analytics_role,
        ARRAY['person_id', 'fact_id', 'from_revision', 'policy_version', 'revision_fingerprint', 'precision_digest']),
      ('health.sleep_verification_event', 'INSERT', 'sleep_verifier', verifier_role, ARRAY['precision_digest'])
    ) AS p(table_name, privilege, capability, bound_role, columns)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = p.table_name::regclass AND a.attname = ANY(p.columns)
    JOIN pg_catalog.pg_roles r ON r.rolname IN ('phisys_' || p.capability, 'myphisys_' || p.capability)
    WHERE (r.rolname = p.bound_role) <> EXISTS (
      SELECT 1 FROM pg_catalog.aclexplode(a.attacl) acl
      WHERE acl.grantee = r.oid AND acl.privilege_type = p.privilege
    )
    ORDER BY p.table_name, a.attnum, r.rolname
  LOOP
    IF change.should_grant THEN
      EXECUTE format('GRANT %s (%I) ON %s TO %I', change.privilege, change.attname, change.table_name, change.rolname);
    ELSE
      EXECUTE format('REVOKE %s (%I) ON %s FROM %I', change.privilege, change.attname, change.table_name, change.rolname);
    END IF;
  END LOOP;

  IF audit_reader <> analytics_role THEN
    EXECUTE format('ALTER POLICY person_scope_analytics ON health.sleep_verification_event TO %I', analytics_role);
  END IF;
END $$;

COMMIT;
