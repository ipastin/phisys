import { Pool, uuidv7, withPerson } from '@myphisys/database';
import { ingest } from '@myphisys/ingestion';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createManualSleepWriter, manualRecords } from '../src/index.js';

if (!process.env.DATABASE_URL || process.env.M1_DISPOSABLE_DB !== '1')
  throw new Error(
    'DB integration tests require DATABASE_URL and M1_DISPOSABLE_DB=1',
  );

const admin = new Pool({ connectionString: process.env.DATABASE_URL });
const appUrl = new URL(process.env.DATABASE_URL);
appUrl.username = 'myphisys_m1_test';
appUrl.password = '';
const app = new Pool({ connectionString: appUrl.toString() });
const personId = uuidv7();
const base = {
  personId,
  externalRecordId: 'manual-entry',
  version: 1,
  recordedAt: '2026-02-01T12:00:00Z',
  effective: { kind: 'local_date' as const, value: '2026-02-01' },
};

beforeAll(async () => {
  await admin.query('INSERT INTO identity.person(id) VALUES ($1)', [personId]);
});
afterAll(async () => {
  await app.end();
  await admin.end();
});

test('manual weight, BP, observation and symptom all pass through Raw and provenance', async () => {
  const inputs = [
    {
      ...base,
      externalRecordId: 'weight',
      type: 'weight' as const,
      value: 160,
      unit: 'lb' as const,
    },
    {
      ...base,
      externalRecordId: 'bp',
      eventKey: 'bp-event',
      type: 'blood_pressure' as const,
      systolic: 120,
      diastolic: 80,
      unit: 'mm[Hg]' as const,
    },
    {
      ...base,
      externalRecordId: 'temp',
      type: 'observation' as const,
      conceptId: 'body_temperature' as const,
      value: 98.6,
      unit: '[degF]',
    },
    {
      ...base,
      externalRecordId: 'symptom',
      type: 'symptom' as const,
      status: 'unknown' as const,
    },
  ];
  for (const input of inputs)
    for (const record of manualRecords(input))
      expect((await ingest(app, record)).state).toBe('imported');
  const facts = await withPerson(app, personId, (db) =>
    db.query('SELECT concept_id, value FROM health.fact ORDER BY concept_id'),
  );
  expect(
    facts.rows.map((row: { concept_id: string }) => row.concept_id),
  ).toEqual([
    'body_temperature',
    'diastolic_bp',
    'symptom',
    'systolic_bp',
    'weight',
  ]);
  expect(
    facts.rows.find(
      (row: { concept_id: string }) => row.concept_id === 'weight',
    )?.value,
  ).toMatchObject({
    originalValue: 160,
    originalUnit: 'lb',
    canonicalUnit: 'kg',
  });
  expect(
    (
      await withPerson(app, personId, (db) =>
        db.query('SELECT count(*)::int AS count FROM health.provenance'),
      )
    ).rows[0]?.count,
  ).toBe(5);
  const deletions = manualRecords({
    ...base,
    externalRecordId: 'bp',
    eventKey: 'bp-event',
    version: 2,
    type: 'delete',
    recordType: 'blood_pressure',
  });
  for (const record of deletions)
    expect((await ingest(app, record)).state).toBe('imported');
  expect(
    (
      await withPerson(app, personId, (db) =>
        db.query(
          "SELECT id FROM health.fact WHERE state='current' AND concept_id IN ('systolic_bp','diastolic_bp')",
        ),
      )
    ).rowCount,
  ).toBe(0);
});

test('exact Manual sleep preserves distinct live profiles and corrects a binary64 collision', async () => {
  const input = {
    ...base,
    externalRecordId: 'exact-sleep',
    eventKey: 'exact-sleep-event',
    type: 'observation' as const,
    conceptId: 'sleep_duration' as const,
    unit: 'h' as const,
    valueText: '8.5000000000000000',
  };
  const fineProfile = {
    id: 'test-decimal',
    version: '1',
    unit: 'h' as const,
    step: { numerator: '1', denominator: '10000000000000000' },
    mode: 'decimal_hours' as const,
    maxDigits: 25,
  };
  const coarseProfile = {
    ...fineProfile,
    id: 'test-ticks',
    step: { numerator: '1', denominator: '10' },
    mode: 'ticks' as const,
  };
  const writeFine = createManualSleepWriter(app, fineProfile);
  const writeCoarse = createManualSleepWriter(app, coarseProfile);
  const first = await writeFine(input);
  expect(first.state).toBe('imported');
  if (first.state !== 'imported') throw new Error('Expected first fact');
  const current = async () =>
    (
      await withPerson(app, personId, (db) =>
        db.query(
          `SELECT id, value, verification_revision::text AS revision
         FROM health.fact WHERE event_key=$1 AND state='current'`,
          [input.eventKey],
        ),
      )
    ).rows[0]!;
  const persisted = await withPerson(app, personId, (db) =>
    db.query('SELECT payload FROM source.raw_record WHERE id=$1', [
      first.rawId,
    ]),
  );
  expect(persisted.rows[0]?.payload.payload.manualSleepCapture).toEqual({
    mode: 'decimal_hours',
    original: { valueText: input.valueText },
    profile: fineProfile,
  });
  expect(await ingest(app, persisted.rows[0]?.payload)).toMatchObject({
    state: 'needs_review',
    reason: 'version_collision',
  });
  expect(await writeFine(input)).toEqual({
    state: 'duplicate',
    rawId: first.rawId,
  });
  const { valueText, ...common } = input;
  const second = await writeCoarse({
    ...common,
    externalRecordId: 'exact-sleep-ticks',
    ticksText: '85',
  });
  expect(second.state).toBe('duplicate');
  const merged = await current();
  expect(merged.id).toBe(first.factId);
  expect(merged.value.manualSleepCaptures).toEqual([
    expect.objectContaining({
      rawId: first.rawId,
      capture: expect.objectContaining({ profile: fineProfile }),
    }),
    expect.objectContaining({
      rawId: second.rawId,
      capture: expect.objectContaining({ profile: coarseProfile }),
    }),
  ]);
  const conflicting = await writeFine({
    ...input,
    externalRecordId: 'exact-sleep-conflict',
    valueText: '8.4999999999999999',
  });
  expect(conflicting).toMatchObject({
    state: 'needs_review',
    reason: 'value_conflict',
  });
  const [tombstone] = manualRecords({
    ...base,
    externalRecordId: 'exact-sleep-ticks',
    eventKey: input.eventKey,
    version: 2,
    type: 'delete',
    recordType: 'single',
  });
  expect((await ingest(app, tombstone!)).state).toBe('imported');
  const remaining = await current();
  expect(BigInt(remaining.revision)).toBe(BigInt(merged.revision) + 1n);
  expect(remaining.value.manualSleepCaptures).toEqual([
    merged.value.manualSleepCaptures[0],
  ]);
  const nextValue = '8.4999999999999999';
  expect(Number(nextValue)).toBe(Number(valueText));
  const corrected = await writeFine({
    ...input,
    version: 2,
    valueText: nextValue,
  });
  expect(corrected).toMatchObject({
    state: 'imported',
    factId: expect.any(String),
  });
  const revised = await current();
  expect(revised.id).not.toBe(first.factId);
  expect(revised.value.canonicalValue).toBe(8.5);
  expect(revised.value.manualSleepCaptures).toEqual([
    expect.objectContaining({
      rawId: corrected.rawId,
      capture: expect.objectContaining({ original: { valueText: nextValue } }),
    }),
  ]);
  const nextProfile = {
    ...fineProfile,
    version: '2',
    step: { numerator: '1', denominator: '20000000000000000' },
  };
  const changed = await createManualSleepWriter(
    app,
    nextProfile,
  )({
    ...input,
    version: 3,
    valueText: nextValue,
  });
  expect(changed.state).toBe('imported');
  const changedFact = await current();
  expect(changedFact.id).not.toBe(revised.id);
  expect(changedFact.value.manualSleepCaptures).toMatchObject([
    { rawId: changed.rawId, capture: { profile: nextProfile } },
  ]);
});

test('a new exact Manual version replaces a single Number-only support', async () => {
  const input = {
    ...base,
    externalRecordId: 'exact-replaces-legacy',
    type: 'observation' as const,
    conceptId: 'sleep_duration' as const,
    unit: 'h' as const,
  };
  const [numberOnly] = manualRecords({ ...input, value: 8.5 });
  const before = await ingest(app, numberOnly!);
  expect(before.state).toBe('imported');
  if (before.state !== 'imported') throw new Error('Expected legacy fact');
  const profile = {
    id: 'test-decimal-tenths',
    version: '1',
    unit: 'h' as const,
    step: { numerator: '1', denominator: '10' },
    mode: 'decimal_hours' as const,
    maxDigits: 4,
  };
  const write = createManualSleepWriter(app, profile);
  profile.step.denominator = '100';
  expect(
    await write({ ...input, version: 2, valueText: '8.55' }),
  ).toMatchObject({
    state: 'quarantined',
    reason: 'invalid_value',
  });
  const after = await write({ ...input, version: 3, valueText: '8.5' });
  expect(after).toMatchObject({
    state: 'imported',
    factId: expect.any(String),
  });
  if (after.state !== 'imported') throw new Error('Expected exact fact');
  const fact = await withPerson(app, personId, (db) =>
    db.query('SELECT supersedes_id, value FROM health.fact WHERE id=$1', [
      after.factId,
    ]),
  );
  expect(fact.rows[0]).toMatchObject({
    supersedes_id: before.factId,
    value: {
      canonicalValue: 8.5,
      manualSleepCaptures: [
        {
          rawId: after.rawId,
          capture: {
            original: { valueText: '8.5' },
            profile: { step: { denominator: '10' } },
          },
        },
      ],
    },
  });
});

test('an exact Manual support survives a legacy Number within conversion tolerance', async () => {
  const input = {
    ...base,
    externalRecordId: 'mixed-legacy',
    eventKey: 'mixed-sleep',
    type: 'observation' as const,
    conceptId: 'sleep_duration' as const,
    unit: 'h' as const,
  };
  const legacyHours = 8.500000000000002;
  const [numberOnly] = manualRecords({ ...input, value: legacyHours });
  const legacy = await ingest(app, numberOnly!);
  expect(legacy.state).toBe('imported');
  if (legacy.state !== 'imported') throw new Error('Expected legacy fact');
  const write = createManualSleepWriter(app, {
    id: 'test-mixed-tenths',
    version: '1',
    unit: 'h',
    step: { numerator: '1', denominator: '10' },
    mode: 'decimal_hours',
    maxDigits: 4,
  });
  const exactInput = {
    ...input,
    externalRecordId: 'mixed-exact',
    valueText: '8.5',
  };
  for (const valueText of ['8.5\u0000', '8.5\uD800'])
    await expect(write({ ...exactInput, valueText })).rejects.toMatchObject({
      code: 'invalid_value',
    });
  const exact = await write(exactInput);
  expect(exact.state).toBe('duplicate');
  const current = async () =>
    (
      await withPerson(app, personId, (db) =>
        db.query(
          "SELECT value, verification_revision::text AS revision FROM health.fact WHERE id=$1 AND state='current'",
          [legacy.factId],
        ),
      )
    ).rows[0]!;
  const mixed = await current();
  expect(mixed.value).toMatchObject({
    originalValue: legacyHours,
    canonicalValue: legacyHours,
    manualSleepCaptures: [
      {
        rawId: exact.rawId,
        capture: { original: { valueText: '8.5' } },
      },
    ],
  });
  const [tombstone] = manualRecords({
    ...base,
    externalRecordId: input.externalRecordId,
    eventKey: input.eventKey,
    version: 2,
    type: 'delete',
    recordType: 'single',
  });
  expect((await ingest(app, tombstone!)).state).toBe('imported');
  const resolved = await current();
  expect(BigInt(resolved.revision)).toBe(BigInt(mixed.revision) + 1n);
  expect(resolved.value).toMatchObject({
    originalValue: 8.5,
    canonicalValue: 8.5,
  });
  expect(resolved.value.manualSleepCaptures).toEqual(
    mixed.value.manualSleepCaptures,
  );
});

test('unsupported manual observation is quarantined after Raw capture', async () => {
  const [record] = manualRecords({
    ...base,
    externalRecordId: 'unsupported',
    type: 'observation',
    conceptId: 'glucose',
    value: 100,
    unit: 'mg/dL',
  });
  if (!record) throw new Error('Missing manual record');
  const result = await ingest(app, record);
  expect(result).toMatchObject({
    state: 'quarantined',
    reason: 'unsupported_unit',
  });
  expect(
    (
      await withPerson(app, personId, (db) =>
        db.query('SELECT id FROM source.raw_record WHERE id=$1', [
          result.rawId,
        ]),
      )
    ).rowCount,
  ).toBe(1);
});
