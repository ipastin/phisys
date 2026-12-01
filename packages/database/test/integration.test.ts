import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { captureManualSleep } from '@phisys/health-core';
import { beforeAll, afterAll, describe, expect, test, vi } from 'vitest';
import {
  createSleepVerificationService,
  exactSleepVerificationPolicy,
  uuidv7,
} from '../src/index.js';
import { readCurrentSleepFacts } from '../src/analytics.js';

if (!process.env.DATABASE_URL || process.env.M1_DISPOSABLE_DB !== '1')
  throw new Error(
    'DB integration tests require DATABASE_URL and M1_DISPOSABLE_DB=1',
  );

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const up = await readFile(
  new URL('../migrations/0001_up.sql', import.meta.url),
  'utf8',
);
const analyticsUp = await readFile(
  new URL('../migrations/0002_up.sql', import.meta.url),
  'utf8',
);
const verificationUp = await readFile(
  new URL('../migrations/0003_up.sql', import.meta.url),
  'utf8',
);
const precisionUp = await readFile(
  new URL('../migrations/0004_up.sql', import.meta.url),
  'utf8',
);
const sleepConflictUp = await readFile(
  new URL('../migrations/0005_up.sql', import.meta.url),
  'utf8',
);
const down = await readFile(
  new URL('../migrations/0001_down.sql', import.meta.url),
  'utf8',
);
const analyticsDown = await readFile(
  new URL('../migrations/0002_down.sql', import.meta.url),
  'utf8',
);
const verificationDown = await readFile(
  new URL('../migrations/0003_down.sql', import.meta.url),
  'utf8',
);
const precisionDown = await readFile(
  new URL('../migrations/0004_down.sql', import.meta.url),
  'utf8',
);
const sleepConflictDown = await readFile(
  new URL('../migrations/0005_down.sql', import.meta.url),
  'utf8',
);

async function migrateAsOwner(...migrations: string[]) {
  const client = await pool.connect();
  try {
    await client.query('SET ROLE phisys_test_migration_owner');
    for (const migration of migrations) await client.query(migration);
  } finally {
    client.release(true);
  }
}

async function runMigrateUpAsOwner(sessionOptions = '') {
  const url = new URL(process.env.DATABASE_URL!);
  const options = url.searchParams.get('options') ?? '';
  url.searchParams.set(
    'options',
    `${options} -c role=phisys_test_migration_owner ${sessionOptions}`.trim(),
  );
  await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL('../dist/migrate.js', import.meta.url)), 'up'],
    { env: { ...process.env, DATABASE_URL: url.toString() } },
  );
}

const auditReadColumns =
  'person_id, fact_id, from_revision, policy_version, revision_fingerprint, precision_digest';

async function expectPrecisionBindings(
  reader: 'phisys' | 'myphisys',
  verifier: 'phisys' | 'myphisys',
) {
  const grants = await pool.query(`SELECT capability, column_name, family
    FROM (VALUES
      ('analytics', 'health.fact', 'verification_revision', 'SELECT'),
      ('sleep_verifier', 'health.sleep_verification_event', 'precision_digest', 'INSERT')
    ) AS grants(capability, table_name, column_name, permission)
    CROSS JOIN (VALUES ('phisys'), ('myphisys')) AS roles(family)
    WHERE has_column_privilege(family || '_' || capability, table_name, column_name, permission)
    UNION ALL
    SELECT 'analytics', column_name, family
    FROM unnest(string_to_array('${auditReadColumns}', ', ')) AS columns(column_name)
    CROSS JOIN (VALUES ('phisys'), ('myphisys')) AS roles(family)
    WHERE has_column_privilege(
      family || '_analytics', 'health.sleep_verification_event', column_name, 'SELECT'
    )`);
  expect(grants.rows).toHaveLength(8);
  expect(grants.rows).toEqual(
    expect.arrayContaining([
      ...`verification_revision, ${auditReadColumns}`
        .split(', ')
        .map((column_name) => ({
          capability: 'analytics',
          column_name,
          family: reader,
        })),
      {
        capability: 'sleep_verifier',
        column_name: 'precision_digest',
        family: verifier,
      },
    ]),
  );
  expect(
    (
      await pool.query(`SELECT roles::text[] FROM pg_policies
        WHERE schemaname='health' AND tablename='sleep_verification_event'
          AND policyname='person_scope_analytics'`)
    ).rows,
  ).toEqual([{ roles: [`${reader}_analytics`] }]);
}

beforeAll(async () => {
  await pool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phisys_test_migration_owner') THEN
      CREATE ROLE phisys_test_migration_owner NOLOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS;
    END IF;
    EXECUTE format('GRANT CREATE ON DATABASE %I TO phisys_test_migration_owner', current_database());
  END $$`);
  await migrateAsOwner(
    up,
    analyticsUp,
    verificationUp,
    precisionUp,
    sleepConflictUp,
  );
});
afterAll(async () => {
  await pool.end();
});

async function seedRaw(personId: string, connectorId: string) {
  const sourceId = uuidv7();
  const recordId = uuidv7();
  const rawId = uuidv7();
  await pool.query('INSERT INTO identity.person(id) VALUES ($1)', [personId]);
  await pool.query(
    'INSERT INTO source.source(id,person_id,connector_id) VALUES ($1,$2,$3)',
    [sourceId, personId, connectorId],
  );
  await pool.query(
    'INSERT INTO source.record(id,person_id,source_id,external_record_id) VALUES ($1,$2,$3,$4)',
    [recordId, personId, sourceId, 'one'],
  );
  await pool.query(
    'INSERT INTO source.raw_record(id,person_id,record_id,version,operation,payload,content_hash,recorded_at) VALUES ($1,$2,$3,1,$4,$5,$6,$7)',
    [rawId, personId, recordId, 'upsert', '{}', 'hash', '2026-01-01T00:00:00Z'],
  );
  return rawId;
}

describe('M1 PostgreSQL foundation', () => {
  test('RLS isolates people and connector cannot write clinical tables', async () => {
    const a = uuidv7();
    const b = uuidv7();
    const sourceA = uuidv7();
    const sourceB = uuidv7();
    await pool.query('INSERT INTO identity.person(id) VALUES ($1),($2)', [
      a,
      b,
    ]);
    await pool.query(
      'INSERT INTO source.source(id,person_id,connector_id) VALUES ($1,$2,$3),($4,$5,$6)',
      [sourceA, a, 'test-a', sourceB, b, 'test-b'],
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE phisys_connector');
      await client.query("SELECT set_config('app.person_id',$1,true)", [a]);
      const visible = await client.query('SELECT id FROM source.source');
      expect(visible.rows.map((r: { id: string }) => r.id)).toEqual([sourceA]);
      await expect(
        client.query('INSERT INTO health.fact(id) VALUES ($1)', [uuidv7()]),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE phisys_connector');
      await client.query("SELECT set_config('app.person_id',$1,true)", [a]);
      await expect(
        client.query(
          'INSERT INTO source.source(id,person_id,connector_id) VALUES ($1,$2,$3)',
          [uuidv7(), b, 'forbidden'],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('Raw is immutable and fact provenance is required', async () => {
    const personId = uuidv7();
    const rawId = await seedRaw(personId, 'raw-test');
    await expect(
      pool.query('UPDATE source.raw_record SET payload=$1 WHERE id=$2', [
        '{}',
        rawId,
      ]),
    ).rejects.toThrow('immutable');
    await expect(
      pool.query(
        'INSERT INTO health.fact(id,person_id,concept_id,kind,value,effective,recorded_at,epistemic,verification,state,event_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [
          uuidv7(),
          personId,
          'weight',
          'observation',
          '{}',
          '{}',
          '2026-01-01T00:00:00Z',
          'source_recorded',
          'unverified',
          'current',
          'missing-provenance',
        ],
      ),
    ).rejects.toMatchObject({ code: '23502' });
  });

  test('verification down resets audited facts under an owner without BYPASSRLS', async () => {
    const personId = uuidv7();
    const rawId = await seedRaw(personId, 'manual');
    const confirmedId = uuidv7();
    const priorId = uuidv7();
    await pool.query(
      `INSERT INTO health.fact (id, person_id, concept_id, kind, value, effective, recorded_at,
          epistemic, verification, state, origin_raw_id)
       SELECT id, $3, 'sleep_duration', 'observation', '{"kind":"quantity","originalValue":8,"originalUnit":"h"}'::jsonb,
          jsonb_build_object('kind', 'local_date', 'value', day), '2026-01-02T12:00:00Z'::timestamptz,
          'user_reported', 'user_verified', 'current', $4
       FROM (VALUES ($1::uuid, '2026-01-01'), ($2::uuid, '2026-01-02')) AS fixture(id, day)`,
      [confirmedId, priorId, personId, rawId],
    );
    await pool.query(
      `INSERT INTO health.sleep_verification_event (person_id, fact_id, from_revision, issuer,
          subject, action, policy_version, revision_fingerprint, supports)
       VALUES ($1, $2, 0, 'https://fixture.example/auth/v1', $3, 'confirm', 'fixture', 'fixture', '[]')`,
      [personId, confirmedId, uuidv7()],
    );

    await migrateAsOwner(precisionDown, precisionUp);
    expect(
      (
        await pool.query(
          'SELECT precision_digest, policy_version FROM health.sleep_verification_event WHERE fact_id=$1',
          [confirmedId],
        )
      ).rows,
    ).toEqual([{ precision_digest: null, policy_version: 'fixture' }]);
    await migrateAsOwner(sleepConflictDown, precisionDown, verificationDown);
    try {
      const facts = await pool.query(
        'SELECT id, verification, origin_raw_id FROM health.fact WHERE id = ANY($1::uuid[])',
        [[confirmedId, priorId]],
      );
      expect(facts.rows).toEqual(
        expect.arrayContaining([
          { id: confirmedId, verification: 'unverified', origin_raw_id: rawId },
          { id: priorId, verification: 'user_verified', origin_raw_id: rawId },
        ]),
      );
      const schema =
        await pool.query(`SELECT relrowsecurity, relforcerowsecurity,
        to_regclass('health.sleep_verification_event') AS audit_table,
        has_table_privilege('phisys_domain', 'health.fact', 'UPDATE') AS domain_update,
        has_column_privilege('phisys_analytics', 'health.fact', 'verification', 'SELECT') AS analytics_read,
        has_column_privilege('phisys_sleep_verifier', 'health.fact', 'verification', 'UPDATE') AS verifier_update
        FROM pg_class WHERE oid = 'health.fact'::regclass`);
      expect(schema.rows[0]).toEqual({
        relrowsecurity: true,
        relforcerowsecurity: true,
        audit_table: null,
        domain_update: true,
        analytics_read: true,
        verifier_update: false,
      });
    } finally {
      await migrateAsOwner(verificationUp, precisionUp, sleepConflictUp);
    }
  });

  test('transaction rollback removes outbox writes; migration down and reapply works', async () => {
    const personId = uuidv7();
    await pool.query('INSERT INTO identity.person(id) VALUES ($1)', [personId]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO jobs.outbox(id,person_id,event_key,type,ref_id) VALUES ($1,$2,$3,$4,$5)',
        [uuidv7(), personId, 'rollback-test', 'test', uuidv7()],
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(
      (
        await pool.query('SELECT id FROM jobs.outbox WHERE event_key=$1', [
          'rollback-test',
        ])
      ).rowCount,
    ).toBe(0);
    await migrateAsOwner(sleepConflictDown, precisionDown, verificationDown);
    expect(
      (
        await pool.query(
          "SELECT to_regclass('identity.person_owner') AS table_name",
        )
      ).rows[0]?.table_name,
    ).toBeNull();
    await migrateAsOwner(
      analyticsDown,
      down,
      up,
      analyticsUp,
      verificationUp,
      precisionUp,
      sleepConflictUp,
    );
    expect(
      (await pool.query("SELECT to_regclass('health.fact') AS table_name"))
        .rows[0]?.table_name,
    ).toBe('health.fact');
    expect(
      (await pool.query("SELECT to_regrole('phisys_analytics') AS role_name"))
        .rows[0]?.role_name,
    ).toBe('phisys_analytics');
    expect(
      (
        await pool.query(
          "SELECT to_regclass('health.sleep_verification_event') AS table_name",
        )
      ).rows[0]?.table_name,
    ).toBe('health.sleep_verification_event');
  });

  const checkSleepConflictRepair = async ({
    historicalIndex,
    resolvedCurrentLink,
    lockTimeout,
  }: {
    historicalIndex: boolean;
    resolvedCurrentLink: boolean;
    lockTimeout?: '100ms' | '0';
  }) => {
    const personId = uuidv7();
    const otherPerson = uuidv7();
    const priorRaw = await seedRaw(personId, 'manual');
    const otherRaw = await seedRaw(otherPerson, 'manual');
    const currentRaw = uuidv7();
    const incomingRaw = uuidv7();
    const priorFact = uuidv7();
    const currentFact = uuidv7();
    const otherFact = uuidv7();
    const conflictId = uuidv7();
    const eventKey = 'manual-sleep:2026-01-01';

    const readState = async (db: Pick<Pool, 'query'> = pool) => ({
      links: (
        await db.query(
          `SELECT id, person_id, existing_fact_id, incoming_raw_id, type, state
             FROM health.conflict WHERE event_key=$1 AND person_id=ANY($2::uuid[]) ORDER BY id`,
          [eventKey, [personId, otherPerson]],
        )
      ).rows,
      facts: (
        await db.query(
          `SELECT id, origin_raw_id, verification, verification_revision::text AS revision
             FROM health.fact WHERE id=ANY($1::uuid[]) ORDER BY id`,
          [[priorFact, currentFact, otherFact]],
        )
      ).rows,
      journal: (
        await db.query(
          `SELECT to_jsonb(e) AS event FROM health.sleep_verification_event e
             WHERE fact_id=ANY($1::uuid[]) ORDER BY fact_id, from_revision`,
          [[priorFact, currentFact, otherFact]],
        )
      ).rows,
    });
    const readIndex = async (db: Pick<Pool, 'query'> = pool) =>
      (
        await db.query(`SELECT idx.name, idx.name::oid AS oid, description.description AS comment,
          description.xmin::text AS comment_version
          FROM (SELECT to_regclass('health.sleep_open_conflict_event_idx') AS name) idx
          LEFT JOIN pg_catalog.pg_description description ON description.objoid=idx.name
            AND description.classoid='pg_class'::regclass AND description.objsubid=0`)
      ).rows[0];

    await migrateAsOwner(sleepConflictDown);
    if (historicalIndex) {
      // Original 0005 left this index present even when it missed the repair.
      await migrateAsOwner(`CREATE INDEX sleep_open_conflict_event_idx ON health.conflict (person_id, event_key)
        WHERE state = 'unresolved'`);
    }
    await pool.query(
      `INSERT INTO source.raw_record (id, person_id, record_id, version, operation, payload, content_hash)
         SELECT $1, person_id, record_id, 2, 'upsert', '{}', 'correction'
         FROM source.raw_record WHERE id=$2`,
      [currentRaw, priorRaw],
    );
    await pool.query(
      `WITH dispute_record AS (
           INSERT INTO source.record (id, person_id, source_id, external_record_id)
           SELECT $1, person_id, id, 'independent-dispute' FROM source.source WHERE person_id=$2
           RETURNING id, person_id
         )
         INSERT INTO source.raw_record (id, person_id, record_id, version, operation, payload, content_hash)
         SELECT $3, person_id, id, 1, 'upsert', '{}', 'dispute' FROM dispute_record`,
      [uuidv7(), personId, incomingRaw],
    );
    await pool.query(
      `INSERT INTO health.fact (id, person_id, concept_id, kind, value, effective, recorded_at,
           epistemic, verification, state, event_key, supersedes_id, origin_raw_id, verification_revision)
         SELECT id, person, 'sleep_duration', 'observation',
           jsonb_build_object('kind', 'quantity', 'originalValue', 7, 'originalUnit', 'h',
             'canonicalValue', 7, 'canonicalUnit', 'h'),
           '{"kind":"local_date","value":"2026-01-01"}', now(),
           'user_reported', verification, state, $1, supersedes, raw, revision
         FROM (VALUES
           ($2::uuid, $5::uuid, 'unverified', 'superseded', NULL::uuid, $7::uuid, 0),
           ($3::uuid, $5::uuid, 'user_verified', 'current', $2::uuid, $8::uuid, 6),
           ($4::uuid, $6::uuid, 'user_verified', 'current', NULL::uuid, $9::uuid, 6)
         ) AS fixture(id, person, verification, state, supersedes, raw, revision)`,
      [
        eventKey,
        priorFact,
        currentFact,
        otherFact,
        personId,
        otherPerson,
        priorRaw,
        currentRaw,
        otherRaw,
      ],
    );
    await pool.query(
      `INSERT INTO health.conflict (id, person_id, event_key, existing_fact_id, incoming_raw_id, type, state)
         SELECT id, $2, $3, fact_id, $5, 'value_conflict', state
         FROM (VALUES ($1::uuid, $4::uuid, 'unresolved'),
                      ($6::uuid, $7::uuid, 'resolved')) AS fixture(id, fact_id, state)
         WHERE state='unresolved' OR $8::boolean`,
      [
        conflictId,
        personId,
        eventKey,
        priorFact,
        incomingRaw,
        uuidv7(),
        currentFact,
        resolvedCurrentLink,
      ],
    );
    await pool.query(
      `WITH support AS (
           INSERT INTO health.provenance (person_id, fact_id, raw_id, transformation)
           VALUES ($1, $2, $3, 'fixture')
           RETURNING raw_id, transformation
         )
         INSERT INTO health.sleep_verification_event (person_id, fact_id, from_revision, issuer,
           subject, action, policy_version, revision_fingerprint, supports)
         SELECT $1, $2, 5, 'https://fixture.example/auth/v1', $4,
           'confirm', 'manual-sleep-verification-v1', repeat('a', 64),
           jsonb_build_array(jsonb_build_object('rawId', support.raw_id, 'sourceId', s.id,
             'connectorId', s.connector_id, 'version', r.version, 'transformation', support.transformation))
         FROM support JOIN source.raw_record r ON r.id=support.raw_id
         JOIN source.record sr ON sr.id=r.record_id
         JOIN source.source s ON s.id=sr.source_id`,
      [personId, currentFact, currentRaw, uuidv7()],
    );

    const index = 'health.sleep_open_conflict_event_idx';
    const beforeIndex = await readIndex();
    expect(beforeIndex).toMatchObject({
      name: historicalIndex ? index : null,
      comment: null,
      comment_version: null,
    });
    const before = await readState();
    expect(before.links).toHaveLength(resolvedCurrentLink ? 2 : 1);
    expect(before.facts).toContainEqual({
      id: currentFact,
      origin_raw_id: currentRaw,
      verification: 'user_verified',
      revision: '6',
    });
    expect(before.journal).toHaveLength(1);

    const timeoutOption =
      lockTimeout === undefined ? '' : `-c lock_timeout=${lockTimeout}`;
    if (lockTimeout !== undefined) {
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');
        await reader.query("SET LOCAL lock_timeout = '1s'");
        const blocker = await reader.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid FROM health.conflict WHERE id=$1',
          [conflictId],
        );
        expect(blocker.rowCount).toBe(1);
        const applicationName = `test-0005-${conflictId}`;
        const statementTimeout = lockTimeout === '100ms' ? '1s' : '5s';
        const [cliExit, lockWait] = await Promise.allSettled([
          runMigrateUpAsOwner(
            `${timeoutOption} -c application_name=${applicationName} -c statement_timeout=${statementTimeout}`,
          ),
          vi.waitFor(
            async () => {
              const waiting = await pool.query(
                `SELECT 1 FROM pg_locks held
                 JOIN pg_locks waiting USING (pid, locktype, mode)
                 JOIN pg_stat_activity cli USING (pid)
                 WHERE cli.application_name=$1 AND $2::int=ANY(pg_blocking_pids(cli.pid))
                   AND held.locktype='relation' AND held.mode='AccessExclusiveLock'
                   AND held.relation='health.fact'::regclass AND held.granted
                   AND waiting.relation='health.conflict'::regclass AND NOT waiting.granted`,
                [applicationName, blocker.rows[0]?.pid],
              );
              expect(
                waiting.rowCount,
                'CLI holds fact and waits for conflict',
              ).toBe(1);
            },
            { interval: 5, timeout: 5000 },
          ),
        ]);
        expect(cliExit).toMatchObject({
          status: 'rejected',
          reason: { code: 1, stderr: expect.stringContaining('55P03') },
        });
        if (lockWait.status === 'rejected') throw lockWait.reason;
        expect(await readState(reader)).toEqual(before);
        expect(await readIndex(reader)).toEqual(beforeIndex);
      } finally {
        try {
          await reader.query('ROLLBACK');
        } finally {
          reader.release(true);
        }
      }
    }

    await runMigrateUpAsOwner(timeoutOption);
    const repaired = await readState();
    expect(repaired.links).toContainEqual({
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      person_id: personId,
      existing_fact_id: currentFact,
      incoming_raw_id: incomingRaw,
      type: 'value_conflict',
      state: 'unresolved',
    });
    expect(repaired.links).toHaveLength(before.links.length + 1);
    expect(repaired.links).toEqual(expect.arrayContaining(before.links));
    expect(repaired.facts).toEqual(
      before.facts.map((fact) =>
        fact.id === currentFact
          ? { ...fact, verification: 'unverified', revision: '7' }
          : fact,
      ),
    );
    expect(repaired.journal).toEqual(before.journal);
    const repairedIndex = await readIndex();
    expect(repairedIndex.name).toBe(index);
    if (resolvedCurrentLink)
      expect(repairedIndex.comment).toEqual(expect.any(String));
    await runMigrateUpAsOwner(timeoutOption);
    expect(await readState()).toEqual(repaired);
    // xmin changes if another COMMENT rewrites the same catalog row.
    expect(await readIndex()).toEqual(repairedIndex);

    await migrateAsOwner(sleepConflictDown);
    try {
      expect((await readIndex()).name).toBeNull();
      expect(await readState()).toEqual(repaired);
    } finally {
      await migrateAsOwner(sleepConflictUp);
    }
    expect(await readState()).toEqual(repaired);
    expect((await readIndex()).name).toBe(index);
    const permissions = await pool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE oid IN ('health.fact'::regclass, 'health.conflict'::regclass)`,
    );
    expect(permissions.rows).toEqual([
      { relrowsecurity: true, relforcerowsecurity: true },
      { relrowsecurity: true, relforcerowsecurity: true },
    ]);
  };

  test.each([
    {
      path: 'before 0005 with no link on the current fact',
      historicalIndex: false,
      resolvedCurrentLink: false,
    },
    {
      path: 'before 0005 with a resolved link on the current fact',
      historicalIndex: false,
      resolvedCurrentLink: true,
    },
    {
      path: 'after original 0005 with a resolved link on the current fact',
      historicalIndex: true,
      resolvedCurrentLink: true,
    },
  ])(
    'migrate up repairs a detached sleep disagreement $path',
    checkSleepConflictRepair,
  );

  test.each(['100ms', '0'] as const)(
    '0005 releases its fact lock when migrate up waits for conflict with lock_timeout=%s and can retry',
    (lockTimeout) =>
      checkSleepConflictRepair({
        historicalIndex: true,
        resolvedCurrentLink: true,
        lockTimeout,
      }),
    12_000,
  );

  test('migrate up repairs historical precision grants and rollback protects exact evidence', async () => {
    const personId = uuidv7();
    const otherPerson = uuidv7();
    const rawId = await seedRaw(personId, 'manual');
    const factId = uuidv7();
    const subject = uuidv7();
    const value = { kind: 'quantity', originalValue: 8, originalUnit: 'h' };
    await pool.query(
      `INSERT INTO health.fact (id, person_id, concept_id, kind, value, effective, recorded_at,
         epistemic, verification, state, origin_raw_id, verification_revision)
       VALUES ($1, $2, 'sleep_duration', 'observation', $3,
         '{"kind":"local_date","value":"2026-01-01"}', now(),
         'user_reported', 'user_verified', 'current', $4, 2)`,
      [factId, personId, value, rawId],
    );
    await pool.query(
      `INSERT INTO health.sleep_verification_event (person_id, fact_id, from_revision, issuer,
         subject, action, policy_version, revision_fingerprint, supports, precision_digest)
       SELECT $1, $2, revision, 'https://fixture.example/auth/v1', $3,
         'confirm', $4, 'fixture', '[]'::jsonb, decode(repeat('ab', 32), 'hex')
       FROM (VALUES (0), (1)) AS generations(revision)`,
      [personId, factId, subject, exactSleepVerificationPolicy],
    );

    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'myphisys_analytics') THEN
        CREATE ROLE myphisys_analytics NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'myphisys_sleep_verifier') THEN
        CREATE ROLE myphisys_sleep_verifier NOLOGIN;
      END IF;
    END $$`);
    await expectPrecisionBindings('phisys', 'phisys');
    // Reproduce the original 0004 grants and policy target over the existing columns.
    await migrateAsOwner(`BEGIN;
      REVOKE INSERT (precision_digest) ON health.sleep_verification_event FROM phisys_sleep_verifier;
      REVOKE SELECT (verification_revision) ON health.fact FROM phisys_analytics;
      REVOKE SELECT (${auditReadColumns}) ON health.sleep_verification_event FROM phisys_analytics;
      GRANT INSERT (precision_digest) ON health.sleep_verification_event TO myphisys_sleep_verifier;
      GRANT SELECT (verification_revision) ON health.fact TO myphisys_analytics;
      GRANT SELECT (${auditReadColumns}) ON health.sleep_verification_event TO myphisys_analytics;
      ALTER POLICY person_scope_analytics ON health.sleep_verification_event TO myphisys_analytics;
    COMMIT;`);
    await expectPrecisionBindings('myphisys', 'myphisys');
    const readEvidence = async () =>
      (
        await pool.query(
          `SELECT f.verification, f.verification_revision, to_jsonb(e) AS audit
           FROM health.fact f JOIN health.sleep_verification_event e ON e.fact_id=f.id
           WHERE f.id=$1 ORDER BY e.from_revision`,
          [factId],
        )
      ).rows;
    const originalEvidence = await readEvidence();
    for (const attempt of [1, 2]) {
      await runMigrateUpAsOwner();
      await expectPrecisionBindings('phisys', 'phisys');
      expect(await readEvidence(), `migrate up attempt ${attempt}`).toEqual(
        originalEvidence,
      );
    }

    expect(
      (
        await pool.query(
          `SELECT
           has_column_privilege('phisys_analytics', 'health.sleep_verification_event', 'precision_digest', 'INSERT') AS analytics_insert,
           has_column_privilege('phisys_analytics', 'health.sleep_verification_event', 'precision_digest', 'UPDATE') AS analytics_update,
           has_column_privilege('phisys_sleep_verifier', 'health.sleep_verification_event', 'precision_digest', 'SELECT') AS verifier_read,
           has_column_privilege('phisys_sleep_verifier', 'health.sleep_verification_event', 'precision_digest', 'INSERT') AS verifier_insert`,
        )
      ).rows,
    ).toEqual([
      {
        analytics_insert: false,
        analytics_update: false,
        verifier_read: false,
        verifier_insert: true,
      },
    ]);

    const client = await pool.connect();
    const readAudit = () =>
      client.query(
        'SELECT from_revision::text FROM health.sleep_verification_event WHERE fact_id=$1',
        [factId],
      );
    try {
      await client.query('BEGIN READ ONLY');
      await client.query('SET LOCAL ROLE phisys_analytics');
      await client.query("SELECT set_config('app.person_id', $1, true)", [
        otherPerson,
      ]);
      expect((await readAudit()).rows).toEqual([]);
      await client.query("SELECT set_config('app.person_id', $1, true)", [
        personId,
      ]);
      expect((await readAudit()).rows).toEqual([{ from_revision: '1' }]);
      for (const query of [
        'SELECT issuer, subject, supports, action FROM health.sleep_verification_event',
        'SELECT payload FROM source.raw_record',
      ]) {
        await client.query('SAVEPOINT denied');
        await expect(client.query(query)).rejects.toMatchObject({
          code: '42501',
        });
        await client.query('ROLLBACK TO SAVEPOINT denied');
        await client.query('RELEASE SAVEPOINT denied');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    await expect(migrateAsOwner(precisionDown)).rejects.toThrow(
      'exact evidence exists',
    );
    await pool.query(
      "UPDATE health.fact SET verification='unverified', verification_revision=3 WHERE id=$1",
      [factId],
    );
    await expect(migrateAsOwner(precisionDown)).rejects.toThrow(
      'exact evidence exists',
    );
    expect(
      (
        await pool.query(
          `SELECT relforcerowsecurity FROM pg_class
         WHERE oid IN ('health.fact'::regclass, 'health.sleep_verification_event'::regclass)`,
        )
      ).rows,
    ).toEqual([{ relforcerowsecurity: true }, { relforcerowsecurity: true }]);
    expect(
      (
        await pool.query(
          'SELECT precision_digest FROM health.sleep_verification_event WHERE fact_id=$1',
          [factId],
        )
      ).rows,
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        precision_digest: Buffer.from('ab'.repeat(32), 'hex'),
      })),
    );

    await pool.query(
      'DELETE FROM health.sleep_verification_event WHERE fact_id=$1',
      [factId],
    );
    await pool.query(
      'UPDATE health.fact SET value=value || \'{"manualSleepCaptures":[]}\'::jsonb WHERE id=$1',
      [factId],
    );
    await expect(migrateAsOwner(precisionDown)).rejects.toThrow(
      'exact evidence exists',
    );
    expect(
      (await pool.query('SELECT value FROM health.fact WHERE id=$1', [factId]))
        .rows,
    ).toEqual([{ value: { ...value, manualSleepCaptures: [] } }]);
    await pool.query('UPDATE health.fact SET value=$2 WHERE id=$1', [
      factId,
      value,
    ]);
  });

  test('migrate up restores a direct column grant even when analytics inherits SELECT', async () => {
    const sourceRole = `phisys_test_select_${randomUUID().replaceAll('-', '')}`;
    const direct = {
      relation: 'health.fact',
      column: 'verification_revision',
      grantee: 'phisys_analytics',
      privilege: 'SELECT',
    };
    const readAcls = async () =>
      (
        await pool.query(`SELECT a.xmin::text AS row_version, jsonb_build_object(
            'relation', a.attrelid::regclass::text, 'column', a.attname,
            'grantee', x.grantee::regrole::text, 'grantor', x.grantor::regrole::text,
            'privilege', x.privilege_type, 'grantable', x.is_grantable) AS acl
          FROM pg_catalog.pg_attribute a
          CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
          WHERE a.attrelid IN ('health.fact'::regclass, 'health.sleep_verification_event'::regclass)
          ORDER BY a.attrelid, a.attnum, x.grantee, x.grantor, x.privilege_type`)
      ).rows;
    const canSelect = async () =>
      (
        await pool.query<{ allowed: boolean }>(`SELECT has_column_privilege(
          'phisys_analytics', 'health.fact', 'verification_revision', 'SELECT') AS allowed`)
      ).rows[0]?.allowed;

    await pool.query(`CREATE ROLE ${sourceRole} NOLOGIN`);
    try {
      await migrateAsOwner(`
        REVOKE SELECT (verification_revision) ON health.fact FROM phisys_analytics;
        GRANT SELECT (verification_revision) ON health.fact TO ${sourceRole};
        GRANT SELECT (person_id) ON health.sleep_verification_event TO ${sourceRole} WITH GRANT OPTION;`);
      expect(await canSelect()).toBe(false);
      await pool.query(`GRANT ${sourceRole} TO phisys_analytics`);
      expect(await canSelect()).toBe(true);
      const before = (await readAcls()).map((row) => row.acl);
      expect(before).not.toContainEqual(expect.objectContaining(direct));
      expect(before).toContainEqual({
        relation: 'health.sleep_verification_event',
        column: 'person_id',
        grantee: sourceRole,
        grantor: 'phisys_test_migration_owner',
        privilege: 'SELECT',
        grantable: true,
      });

      await runMigrateUpAsOwner();
      const repaired = await readAcls();
      const grants = repaired.map((row) => row.acl);
      expect(grants).toContainEqual({
        ...direct,
        grantor: 'phisys_test_migration_owner',
        grantable: false,
      });
      expect(grants).toHaveLength(before.length + 1);
      expect(grants).toEqual(expect.arrayContaining(before));

      await runMigrateUpAsOwner();
      // xmin detects an unnecessary rewrite even if the privileges stay the same.
      expect(await readAcls()).toEqual(repaired);
    } finally {
      await migrateAsOwner(`
        GRANT SELECT (verification_revision) ON health.fact TO phisys_analytics;
        REVOKE SELECT (verification_revision) ON health.fact FROM ${sourceRole};
        REVOKE SELECT (person_id) ON health.sleep_verification_event FROM ${sourceRole};`);
      await pool.query(`DROP ROLE ${sourceRole}`);
    }
  });

  test('legacy verifier and analytics use the database bindings when new roles exist in the cluster', async () => {
    // Recreate the legacy foundation names while keeping cluster-wide Phisys roles.
    const legacyFoundation = up.replace(
      /\bphisys_(connector|domain)\b/g,
      'myphisys_$1',
    );
    await migrateAsOwner(
      sleepConflictDown,
      precisionDown,
      verificationDown,
      analyticsDown,
      down,
    );
    await migrateAsOwner(legacyFoundation, analyticsUp, verificationUp);
    await migrateAsOwner(
      'ALTER POLICY person_scope_sleep_verifier ON health.fact TO phisys_sleep_verifier',
      'ALTER POLICY person_scope_sleep_verifier ON health.sleep_verification_event TO phisys_sleep_verifier',
      precisionUp,
    );
    await expectPrecisionBindings('myphisys', 'phisys');
    await migrateAsOwner(precisionDown);
    expect(
      (
        await pool.query(
          "SELECT has_column_privilege('myphisys_analytics', 'health.fact', 'verification_revision', 'SELECT') AS allowed",
        )
      ).rows,
    ).toEqual([{ allowed: false }]);
    await migrateAsOwner(
      precisionUp,
      'ALTER POLICY person_scope_sleep_verifier ON health.fact TO myphisys_sleep_verifier',
      'ALTER POLICY person_scope_sleep_verifier ON health.sleep_verification_event TO myphisys_sleep_verifier',
      sleepConflictUp,
    );
    await expectPrecisionBindings('myphisys', 'phisys');
    await runMigrateUpAsOwner();
    await expectPrecisionBindings('myphisys', 'myphisys');
    await checkSleepConflictRepair({
      historicalIndex: true,
      resolvedCurrentLink: true,
    });
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phisys_test_legacy_reader') THEN
        CREATE ROLE phisys_test_legacy_reader LOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'phisys_test_legacy_verifier') THEN
        CREATE ROLE phisys_test_legacy_verifier LOGIN;
      END IF;
    END $$`);
    await pool.query('GRANT myphisys_analytics TO phisys_test_legacy_reader');
    await pool.query(
      'GRANT myphisys_sleep_verifier TO phisys_test_legacy_verifier',
    );
    const personId = uuidv7();
    const rawId = await seedRaw(personId, 'manual');
    const roleUrl = new URL(process.env.DATABASE_URL!);
    roleUrl.password = '';
    roleUrl.username = 'phisys_test_legacy_reader';
    const reader = new Pool({ connectionString: roleUrl.toString() });
    roleUrl.username = 'phisys_test_legacy_verifier';
    const verifier = new Pool({ connectionString: roleUrl.toString() });

    const factId = uuidv7();
    const subject = randomUUID();
    const projectUrl = 'https://verification.example';
    const issuer = `${projectUrl}/auth/v1`;
    const claims = Buffer.from(
      JSON.stringify({ sub: subject, session_id: randomUUID() }),
    ).toString('base64url');
    const token = `synthetic.${claims}.fixture`;
    const verification = createSleepVerificationService(verifier, {
      projectUrl,
      publishableKey: 'sb_publishable_fixture',
    });

    const bindOwner = () =>
      pool.query(
        'INSERT INTO identity.person_owner(issuer, subject, person_id) VALUES ($1,$2,$3)',
        [issuer, subject, personId],
      );

    try {
      await bindOwner();
      await pool.query(
        `INSERT INTO health.fact (id, person_id, concept_id, kind, value, effective, recorded_at,
          epistemic, verification, state, origin_raw_id)
         VALUES ($1,$2,'sleep_duration','observation',
          '{"kind":"quantity","originalValue":8,"originalUnit":"h"}',
          '{"kind":"local_date","value":"2026-01-01"}','2026-01-02T12:00:00Z',
          'user_reported','unverified','current',$3)`,
        [factId, personId, rawId],
      );
      await pool.query(
        "INSERT INTO health.provenance(person_id, fact_id, raw_id, transformation) VALUES ($1,$2,$3,'fixture')",
        [personId, factId, rawId],
      );

      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (url) => {
          if (url === `${issuer}/health`)
            return Response.json({ version: 'v2.198.0' });
          if (url === `${issuer}/user/oauth/grants`) return Response.json([]);
          expect(url).toBe(`${issuer}/user`);
          return Response.json({
            id: subject,
            role: 'authenticated',
            is_anonymous: false,
          });
        }),
      );
      const readSleep = () =>
        readCurrentSleepFacts(reader, personId, '2026-01-01', '2026-01-08');
      const preview = await verification.getRevision(token, factId);
      expect(preview).toMatchObject({
        factId,
        verification: 'unverified',
        supports: [{ rawId, connectorId: 'manual' }],
      });
      expect(await verification.confirm(token, preview)).toEqual({
        verification: 'user_verified',
      });
      expect(await readSleep()).toMatchObject([
        {
          id: factId,
          verification: 'user_verified',
          supports: preview.supports,
        },
      ]);
      const confirmed = await verification.getRevision(token, factId);
      expect(await verification.revoke(token, confirmed)).toEqual({
        verification: 'unverified',
      });
      expect(await readSleep()).toMatchObject([
        { id: factId, verification: 'unverified' },
      ]);
      expect(
        (
          await pool.query(
            `SELECT action, issuer, subject, supports FROM health.sleep_verification_event
         WHERE fact_id=$1 ORDER BY from_revision`,
            [factId],
          )
        ).rows,
      ).toEqual(
        ['confirm', 'revoke'].map((action) => ({
          action,
          issuer,
          subject,
          supports: preview.supports,
        })),
      );
      expect(
        (
          await pool.query(`SELECT
        has_column_privilege('myphisys_sleep_verifier', 'source.raw_record', 'payload', 'SELECT') AS verifier_payload,
        has_column_privilege('myphisys_analytics', 'health.sleep_verification_event', 'supports', 'SELECT') AS analytics_audit,
        has_column_privilege('myphisys_sleep_verifier', 'health.sleep_verification_event', 'precision_digest', 'INSERT') AS legacy_verifier_digest,
        has_column_privilege('myphisys_analytics', 'health.sleep_verification_event', 'precision_digest', 'SELECT') AS legacy_analytics_digest,
        has_column_privilege('phisys_sleep_verifier', 'health.sleep_verification_event', 'precision_digest', 'INSERT') AS new_verifier_digest,
        has_column_privilege('phisys_analytics', 'health.sleep_verification_event', 'precision_digest', 'SELECT') AS new_analytics_digest
      `)
        ).rows[0],
      ).toEqual({
        verifier_payload: false,
        analytics_audit: false,
        legacy_verifier_digest: true,
        legacy_analytics_digest: true,
        new_verifier_digest: false,
        new_analytics_digest: false,
      });

      const revoked = await verification.getRevision(token, factId);
      await verification.confirm(token, revoked);
      await migrateAsOwner(sleepConflictDown, precisionDown, verificationDown);
      expect(
        (
          await pool.query('SELECT verification FROM health.fact WHERE id=$1', [
            factId,
          ])
        ).rows,
      ).toEqual([{ verification: 'unverified' }]);
      expect(
        (
          await pool.query(`SELECT
        to_regclass('health.sleep_verification_event') AS audit_table,
        has_column_privilege('myphisys_sleep_verifier', 'health.fact', 'verification', 'UPDATE') AS verifier_update
      `)
        ).rows[0],
      ).toEqual({ audit_table: null, verifier_update: false });

      await migrateAsOwner(analyticsDown);
      expect(
        (
          await pool.query(
            "SELECT has_schema_privilege('myphisys_analytics', 'health', 'USAGE') AS allowed",
          )
        ).rows[0]?.allowed,
      ).toBe(false);
      expect(
        (
          await pool.query('SELECT id FROM identity.person WHERE id=$1', [
            personId,
          ])
        ).rows[0]?.id,
      ).toBe(personId);

      await migrateAsOwner(
        analyticsUp,
        verificationUp,
        precisionUp,
        sleepConflictUp,
      );
      await bindOwner();
      expect(await verification.getRevision(token, factId)).toEqual(preview);
      expect(await readSleep()).toMatchObject([
        { id: factId, verification: 'unverified', supports: preview.supports },
      ]);

      const { capture, hours } = captureManualSleep(
        {
          id: 'fixture',
          version: '1',
          unit: 'h',
          step: { numerator: '1', denominator: '10' },
          mode: 'decimal_hours',
          maxDigits: 2,
        },
        { valueText: '8.5' },
      );
      await pool.query('UPDATE health.fact SET value=$2 WHERE id=$1', [
        factId,
        {
          kind: 'quantity',
          originalValue: hours,
          originalUnit: 'h',
          canonicalValue: hours,
          canonicalUnit: 'h',
          manualSleepCaptures: [{ rawId, capture }],
        },
      ]);
      const exact = await verification.getRevision(token, factId);
      expect(exact.supports).toMatchObject([{ rawId, capture }]);
      await expect(verification.confirm(token, exact)).resolves.toEqual({
        verification: 'user_verified',
      });
      const [fact] = await readSleep();
      expect(fact).toMatchObject({
        id: factId,
        precision: {
          status: 'verified',
          policyVersion: exactSleepVerificationPolicy,
          seconds: { numerator: '30600', denominator: '1' },
          digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      if (fact?.precision?.status !== 'verified')
        throw new Error('Expected precision from the legacy analytics login');
      const digest = fact.precision.digest;
      const verified = await verification.getRevision(token, factId);
      await expect(verification.revoke(token, verified)).resolves.toEqual({
        verification: 'unverified',
      });
      expect(await readSleep()).toMatchObject([
        { id: factId, precision: { status: 'unavailable' } },
      ]);

      // Delete only the synthetic capture to verify the historical digest independently blocks down.
      await pool.query(
        "UPDATE health.fact SET value=value-'manualSleepCaptures' WHERE id=$1",
        [factId],
      );
      await expect(migrateAsOwner(precisionDown)).rejects.toThrow(
        'exact evidence exists',
      );
      expect(
        (
          await pool.query(
            "SELECT encode(precision_digest, 'hex') AS digest FROM health.sleep_verification_event WHERE fact_id=$1 AND action=$2",
            [factId, 'confirm'],
          )
        ).rows,
      ).toEqual([{ digest }]);
      await pool.query(
        'DELETE FROM health.sleep_verification_event WHERE fact_id=$1',
        [factId],
      );
    } finally {
      vi.unstubAllGlobals();
      await Promise.all([reader.end(), verifier.end()]);
    }
    await migrateAsOwner(
      sleepConflictDown,
      precisionDown,
      verificationDown,
      analyticsDown,
      down,
      up,
      analyticsUp,
      verificationUp,
      precisionUp,
      sleepConflictUp,
    );
  });
});
