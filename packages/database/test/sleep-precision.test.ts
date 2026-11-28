import { captureManualSleep } from '@myphisys/health-core';
import { expect, test } from 'vitest';
import { inspectSleepCaptures } from '../src/sleep-precision.js';

test('a mixed preview preserves exact capture despite a one-ULP legacy scalar difference', () => {
  const { capture, hours } = captureManualSleep(
    {
      id: 'fixture',
      version: '1',
      unit: 'h',
      step: { numerator: '1', denominator: '1000000000000000' },
      mode: 'decimal_hours',
      maxDigits: 16,
    },
    { valueText: '8.000000000000002' },
  );
  expect(hours - 8).toBe(2 ** -49);
  const exact = {
    rawId: 'exact-raw',
    sourceId: 'exact-source',
    connectorId: 'manual',
    version: 1,
    transformation: 'fixture-v1',
  };
  const legacy = { ...exact, rawId: 'legacy-raw', sourceId: 'legacy-source' };
  const value = {
    kind: 'quantity',
    originalValue: 8,
    originalUnit: 'h',
    canonicalValue: 8,
    canonicalUnit: 'h',
    manualSleepCaptures: [{ rawId: exact.rawId, capture }],
  };

  expect(inspectSleepCaptures(value, [exact, legacy])).toEqual({
    supports: [{ ...exact, capture }, legacy],
    evidence: { status: 'unavailable', reason: 'missing_precision_evidence' },
  });
  expect(inspectSleepCaptures(value, [exact]).evidence).toEqual({
    status: 'unavailable',
    reason: 'support_mismatch',
  });
  expect(
    inspectSleepCaptures(
      { ...value, originalValue: hours, canonicalValue: hours },
      [exact],
    ).evidence,
  ).toMatchObject({ status: 'ready' });
});
