BEGIN;

ALTER TABLE health.sleep_verification_event ADD COLUMN precision_digest bytea
  CHECK (precision_digest IS NULL OR (
    octet_length(precision_digest) = 32
    AND action = 'confirm'
    AND policy_version = 'manual-sleep-verification-exact-v1'
  ));

GRANT INSERT (precision_digest)
  ON health.sleep_verification_event TO myphisys_sleep_verifier;
GRANT SELECT (verification_revision) ON health.fact TO myphisys_analytics;
GRANT SELECT (person_id, fact_id, from_revision, policy_version, revision_fingerprint, precision_digest)
  ON health.sleep_verification_event TO myphisys_analytics;

CREATE POLICY person_scope_analytics ON health.sleep_verification_event
  FOR SELECT TO myphisys_analytics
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

COMMIT;
