BEGIN;

-- Hold both tables in the verifier's lock order while the owner checks every generation.
LOCK TABLE health.fact, health.sleep_verification_event IN ACCESS EXCLUSIVE MODE;
ALTER TABLE health.fact NO FORCE ROW LEVEL SECURITY;
ALTER TABLE health.sleep_verification_event NO FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM health.fact WHERE value ? 'manualSleepCaptures'
  ) OR EXISTS (
    SELECT 1 FROM health.sleep_verification_event
    WHERE precision_digest IS NOT NULL
      OR policy_version = 'manual-sleep-verification-exact-v1'
  ) THEN
    RAISE EXCEPTION 'Cannot remove Manual sleep precision while exact evidence exists';
  END IF;
END $$;

ALTER TABLE health.fact FORCE ROW LEVEL SECURITY;
ALTER TABLE health.sleep_verification_event FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  analytics_role name;
  verifier_role name;
BEGIN
  SELECT roles[1] INTO STRICT analytics_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'sleep_verification_event'
      AND policyname = 'person_scope_analytics' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_analytics', 'myphisys_analytics');

  SELECT roles[1] INTO STRICT verifier_role
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'health' AND tablename = 'sleep_verification_event'
      AND policyname = 'person_scope_sleep_verifier' AND cardinality(roles) = 1
      AND roles[1] IN ('phisys_sleep_verifier', 'myphisys_sleep_verifier');

  EXECUTE format($grants$
    DROP POLICY person_scope_analytics ON health.sleep_verification_event;
    REVOKE SELECT (verification_revision) ON health.fact FROM %1$I;
    REVOKE SELECT (person_id, fact_id, from_revision, policy_version, revision_fingerprint, precision_digest)
      ON health.sleep_verification_event FROM %1$I;
    REVOKE INSERT (precision_digest)
      ON health.sleep_verification_event FROM %2$I;
  $grants$, analytics_role, verifier_role);
END $$;

ALTER TABLE health.sleep_verification_event DROP COLUMN precision_digest;

COMMIT;
