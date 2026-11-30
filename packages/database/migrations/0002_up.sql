BEGIN;

DO $$
DECLARE
  analytics_role name;
  tab text;
BEGIN
  -- The foundation policy identifies this database even when both families exist in the cluster.
  SELECT CASE role_name WHEN 'phisys_domain' THEN 'phisys_analytics' ELSE 'myphisys_analytics' END
    INTO STRICT analytics_role
    FROM pg_catalog.pg_policies
    CROSS JOIN LATERAL unnest(roles) AS bound(role_name)
    WHERE schemaname = 'health' AND tablename = 'fact' AND policyname = 'person_scope'
      AND role_name IN ('phisys_domain', 'myphisys_domain');

  IF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = analytics_role
      AND (rolcanlogin OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Role % must be a non-login capability role', analytics_role;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = analytics_role) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN', analytics_role);
  END IF;

  EXECUTE format($grants$
    GRANT USAGE ON SCHEMA health, source TO %1$I;
    GRANT SELECT (id, person_id, concept_id, state, effective, value, verification, epistemic)
      ON health.fact TO %1$I;
    GRANT SELECT (person_id, fact_id, raw_id, transformation)
      ON health.provenance TO %1$I;
    GRANT SELECT (person_id, existing_fact_id, state)
      ON health.conflict TO %1$I;
    GRANT SELECT (id, person_id, connector_id)
      ON source.source TO %1$I;
    GRANT SELECT (id, person_id, source_id)
      ON source.record TO %1$I;
    GRANT SELECT (id, person_id, record_id, version, operation)
      ON source.raw_record TO %1$I;
    GRANT SELECT (id, person_id, raw_id)
      ON source.quarantine TO %1$I;
  $grants$, analytics_role);

  FOREACH tab IN ARRAY ARRAY[
    'health.fact', 'health.provenance', 'health.conflict',
    'source.source', 'source.record', 'source.raw_record', 'source.quarantine'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY person_scope_analytics ON %s FOR SELECT TO %I USING (person_id = nullif(current_setting(''app.person_id'', true), '''')::uuid)',
      tab, analytics_role
    );
  END LOOP;
END $$;

COMMIT;
