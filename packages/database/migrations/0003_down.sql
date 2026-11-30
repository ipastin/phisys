BEGIN;

-- Let the table owner reset statuses before their audit evidence is removed.
ALTER TABLE health.fact NO FORCE ROW LEVEL SECURITY;
ALTER TABLE health.sleep_verification_event NO FORCE ROW LEVEL SECURITY;

UPDATE health.fact f SET verification = 'unverified'
WHERE f.verification = 'user_verified' AND EXISTS (
  SELECT 1 FROM health.sleep_verification_event e
  WHERE e.person_id = f.person_id AND e.fact_id = f.id
);

ALTER TABLE health.fact FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  verifier_role name;
  tab text;
BEGIN
  SELECT roles[1] INTO STRICT verifier_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'fact'
      AND policyname = 'person_scope_sleep_verifier' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_sleep_verifier', 'myphisys_sleep_verifier');

  FOREACH tab IN ARRAY ARRAY[
    'health.fact', 'health.provenance', 'health.conflict', 'source.source',
    'source.record', 'source.raw_record', 'source.quarantine'
  ] LOOP
    EXECUTE format('DROP POLICY person_scope_sleep_verifier ON %s', tab);
  END LOOP;

  EXECUTE format($grants$
    REVOKE SELECT (id, person_id, concept_id, kind, state, effective, value, verification,
                   verification_revision, epistemic),
      UPDATE (verification, verification_revision)
      ON health.fact FROM %1$I;
    REVOKE SELECT (person_id, fact_id, raw_id, transformation)
      ON health.provenance FROM %1$I;
    REVOKE SELECT (person_id, existing_fact_id, state)
      ON health.conflict FROM %1$I;
    REVOKE SELECT (id, person_id, connector_id)
      ON source.source FROM %1$I;
    REVOKE SELECT (id, person_id, source_id)
      ON source.record FROM %1$I;
    REVOKE SELECT (id, person_id, record_id, version, operation)
      ON source.raw_record FROM %1$I;
    REVOKE SELECT (id, person_id, raw_id)
      ON source.quarantine FROM %1$I;
    REVOKE USAGE ON SCHEMA identity, health, source FROM %1$I;
  $grants$, verifier_role);
END $$;

DROP TABLE health.sleep_verification_event;
ALTER TABLE health.fact DROP COLUMN verification_revision;
DROP TABLE identity.person_owner;
-- The now-unprivileged cluster-wide role is retained, as with migration 0002.

COMMIT;
