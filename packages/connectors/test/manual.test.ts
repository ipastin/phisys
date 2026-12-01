import { expect, test } from 'vitest';
import {
  createManualSleepWriter,
  manualRecords,
  type ManualSleepInput,
} from '../src/index.js';

const base = {
  personId: 'person',
  externalRecordId: 'bp-1',
  version: 1,
  recordedAt: '2026-10-15T12:00:00Z',
  effective: { kind: 'local_date' as const, value: '2026-10-15' },
};

test('blood pressure preserves both components and shared time', () => {
  const records = manualRecords({
    ...base,
    type: 'blood_pressure',
    systolic: 120,
    diastolic: 80,
    unit: 'mm[Hg]',
  });
  expect(records.map((r) => r.externalRecordId)).toEqual([
    'bp-1:systolic',
    'bp-1:diastolic',
  ]);
  expect(records.map((r) => r.payload.effective)).toEqual([
    base.effective,
    base.effective,
  ]);
});

test('manual delete emits a tombstone representation', () => {
  expect(
    manualRecords({ ...base, type: 'delete', recordType: 'single' })[0],
  ).toMatchObject({ operation: 'delete', connectorId: 'manual', version: 1 });
  expect(
    manualRecords({
      ...base,
      type: 'delete',
      recordType: 'blood_pressure',
    }).map((r) => r.externalRecordId),
  ).toEqual(['bp-1:systolic', 'bp-1:diastolic']);
});

test('exact sleep mapping preserves only the declared original and mode', async () => {
  const input = {
    ...base,
    type: 'observation',
    conceptId: 'sleep_duration',
    unit: 'h',
    valueText: '8.5000000000000000',
  } satisfies ManualSleepInput;
  expect(manualRecords(input)[0]?.payload).toEqual({
    conceptId: 'sleep_duration',
    kind: 'observation',
    effective: base.effective,
    manualSleepCapture: {
      mode: 'decimal_hours',
      original: { valueText: '8.5000000000000000' },
    },
  });
  expect(() =>
    manualRecords({ ...input, ticksText: '85' } as unknown as ManualSleepInput),
  ).toThrow();
  expect(() =>
    manualRecords({ ...input, profile: { step: '0.1' } } as ManualSleepInput),
  ).toThrow();
  expect(() =>
    manualRecords({ ...input, verified: true } as ManualSleepInput),
  ).toThrow();
  const write = createManualSleepWriter(
    {} as Parameters<typeof createManualSleepWriter>[0],
  );
  await expect(write(input)).rejects.toThrow('configured Manual sleep capture');
});
