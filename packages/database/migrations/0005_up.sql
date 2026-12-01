BEGIN;

-- Waiting for conflict can already block fact readers. Keep any shorter session limit.
SELECT set_config('lock_timeout', '2s', true)
FROM pg_catalog.pg_settings
WHERE name = 'lock_timeout' AND (setting::integer = 0 OR setting::integer > 2000);

-- Acquire the policy DDL locks in writer order before inspecting either table.
LOCK TABLE health.fact, health.conflict IN ACCESS EXCLUSIVE MODE;
CREATE INDEX IF NOT EXISTS sleep_open_conflict_event_idx ON health.conflict (person_id, event_key)
  WHERE state = 'unresolved';

-- The migration owner may run under FORCE RLS. These policies exist only in this transaction.
CREATE POLICY sleep_repair_fact ON health.fact TO CURRENT_USER
  USING (concept_id = 'sleep_duration' AND state = 'current')
  WITH CHECK (concept_id = 'sleep_duration' AND state = 'current');
CREATE POLICY sleep_repair_read ON health.conflict FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY sleep_repair_link ON health.conflict FOR INSERT TO CURRENT_USER WITH CHECK (state = 'unresolved');

WITH missing AS (
  SELECT DISTINCT f.person_id, f.id, f.event_key, c.incoming_raw_id, c.type
  FROM health.fact f
  JOIN health.conflict c ON c.person_id = f.person_id AND c.event_key = f.event_key
  WHERE f.concept_id = 'sleep_duration' AND f.state = 'current'
    AND c.state = 'unresolved' AND c.existing_fact_id <> f.id
    AND NOT EXISTS (
      SELECT 1 FROM health.conflict linked
      WHERE linked.person_id = f.person_id AND linked.existing_fact_id = f.id
        AND linked.incoming_raw_id = c.incoming_raw_id AND linked.type = c.type
        AND linked.state = 'unresolved'
    )
), attached AS (
  INSERT INTO health.conflict (id, person_id, event_key, existing_fact_id, incoming_raw_id, type)
  SELECT
    -- PostgreSQL 16: UUIDv7 milliseconds and version, with random bits and the RFC variant.
    (lpad(to_hex(floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint), 12, '0') ||
      '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14))::uuid,
    person_id, event_key, id, incoming_raw_id, type
  FROM missing
  RETURNING person_id, existing_fact_id
)
UPDATE health.fact f
SET verification = CASE WHEN f.verification = 'user_verified' THEN 'unverified' ELSE f.verification END,
    verification_revision = f.verification_revision + 1
WHERE EXISTS (
  SELECT 1 FROM attached a WHERE a.person_id = f.person_id AND a.existing_fact_id = f.id
);

DROP POLICY sleep_repair_link ON health.conflict;
DROP POLICY sleep_repair_read ON health.conflict;
DROP POLICY sleep_repair_fact ON health.fact;

COMMENT ON INDEX health.sleep_open_conflict_event_idx IS '0005 v2: unresolved sleep links repaired';

COMMIT;
