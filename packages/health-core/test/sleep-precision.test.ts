import { expect, test } from 'vitest';
import {
  captureManualSleep,
  compareExact,
  decodeSleepCapture,
  exactFraction,
  exactSleepSeconds,
  meanExact,
  subtractExact,
  type SleepCaptureProfile,
  type SleepOriginal,
} from '../src/index.js';

const grid: SleepCaptureProfile = {
  id: 'synthetic-hours',
  version: '1',
  unit: 'h',
  mode: 'decimal_hours',
  step: { numerator: '1', denominator: '10000000000000000' },
  maxDigits: 20,
};

test('preserves two distinct originals on either side of the same binary64 value', () => {
  const exact = (valueText: string) => captureManualSleep(grid, { valueText });
  const values = [
    '8.4999999999999999',
    '8.5000000000000000',
    '8.5000000000000001',
  ].map(exact);
  expect(values.map((v) => v.hours)).toEqual([8.5, 8.5, 8.5]);
  const [low, middle, high] = values.map((v) => exactSleepSeconds(v.capture));
  expect(compareExact(low!, middle!)).toBe(-1);
  expect(compareExact(middle!, high!)).toBe(-1);
  expect(meanExact(low!, high!)).toEqual(middle);
  expect(subtractExact(middle!, low!)).toEqual(
    exactFraction(36n, 100_000_000_000_000n),
  );
  expect(decodeSleepCapture(values[1]!.capture, 8.5)).toEqual(
    values[1]!.capture,
  );
  expect(
    decodeSleepCapture({ ...values[1]!.capture, ticks: '1' }, 8.5),
  ).toBeUndefined();
  expect(decodeSleepCapture(values[1]!.capture, 8.6)).toBeUndefined();
});

test('tick profiles round the exact rational only for the legacy numeric projection', () => {
  const ticks = {
    ...grid,
    mode: 'ticks' as const,
    step: { numerator: '1', denominator: '9007199254740992' },
  };
  expect(
    captureManualSleep(ticks, { ticksText: '9007199254740993' }).hours,
  ).toBe(1);
  expect(
    captureManualSleep(ticks, { ticksText: '9007199254740995' }).hours,
  ).toBe(1 + 2 ** -51);
  const third = captureManualSleep(
    { ...ticks, step: { numerator: '1', denominator: '3' } },
    { ticksText: '1' },
  );
  expect(third.hours).toBe(1 / 3);
  expect(exactSleepSeconds(third.capture)).toEqual({
    numerator: '1200',
    denominator: '1',
  });
});

test('validates the supplied grid, duration range, bounded syntax and exactly one original', () => {
  const coarse = { ...grid, step: { numerator: '1', denominator: '10' } };
  for (const original of [
    { valueText: '8.001' },
    { valueText: '25.1' },
    { valueText: '0'.repeat(70) },
    { valueText: '-1' },
    { valueText: '8e0' },
    { ticksText: '80' },
    { valueText: '8', ticksText: '80' },
    { valueText: '8', verified: true },
  ])
    expect(() =>
      captureManualSleep(coarse, original as SleepOriginal),
    ).toThrow();
  expect(() =>
    captureManualSleep(
      { ...coarse, step: { numerator: '1', denominator: '0' } },
      { valueText: '0' },
    ),
  ).toThrow();
  expect(captureManualSleep(coarse, { valueText: '0' }).hours).toBe(0);
  expect(captureManualSleep(coarse, { valueText: '25.0' }).hours).toBe(25);
});
