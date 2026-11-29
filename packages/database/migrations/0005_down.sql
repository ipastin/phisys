BEGIN;

-- Recovered dispute evidence and invalidated verification generations survive downgrade.
DROP INDEX health.sleep_open_conflict_event_idx;

COMMIT;
