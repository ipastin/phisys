BEGIN;

ALTER TABLE health.sleep_verification_event ADD COLUMN precision_digest bytea
  CHECK (precision_digest IS NULL OR (
    octet_length(precision_digest) = 32
    AND action = 'confirm'
    AND policy_version = 'manual-sleep-verification-exact-v1'
  ));

DO $$
DECLARE
  analytics_role name;
  verifier_role name;
BEGIN
  SELECT roles[1] INTO STRICT analytics_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'fact'
      AND policyname = 'person_scope_analytics' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_analytics', 'myphisys_analytics');

  SELECT roles[1] INTO STRICT verifier_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'sleep_verification_event'
      AND policyname = 'person_scope_sleep_verifier' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_sleep_verifier', 'myphisys_sleep_verifier');

  EXECUTE format($grants$
    GRANT INSERT (precision_digest)
      ON health.sleep_verification_event TO %2$I;
    GRANT SELECT (verification_revision) ON health.fact TO %1$I;
    GRANT SELECT (person_id, fact_id, from_revision, policy_version, revision_fingerprint, precision_digest)
      ON health.sleep_verification_event TO %1$I;

    CREATE POLICY person_scope_analytics ON health.sleep_verification_event
      FOR SELECT TO %1$I
      USING (
        person_id = nullif(current_setting('app.person_id', true), '')::uuid
        AND action = 'confirm'
        AND policy_version = 'manual-sleep-verification-exact-v1'
        AND precision_digest IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM health.fact f
          WHERE f.person_id = sleep_verification_event.person_id
            AND f.id = sleep_verification_event.fact_id
            AND f.concept_id = 'sleep_duration' AND f.state = 'current'
            AND f.epistemic = 'user_reported' AND f.verification = 'user_verified'
            AND f.effective->>'kind' = 'local_date'
            AND f.verification_revision - 1 = sleep_verification_event.from_revision
            AND NOT EXISTS (
              SELECT 1 FROM health.conflict c
              WHERE c.person_id = f.person_id AND c.existing_fact_id = f.id
                AND c.state = 'unresolved'
            )
        )
      );
  $grants$, analytics_role, verifier_role);
END $$;

COMMIT;
