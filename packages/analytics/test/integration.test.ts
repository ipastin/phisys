import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import {
  createSleepVerificationService,
  Pool,
  readCurrentSleepFacts,
  uuidv7,
} from '@phisys/database';
import { ingest } from '@phisys/ingestion';
import {
  createManualSleepWriter,
  manualRecords,
} from '../../connectors/src/index.js';
import { goldenRecords } from '../../ingestion/test/golden.js';
import {
  sleepBaselineTrend,
  sleepMeaningfulness,
  sleepMetricStatePair,
  sleepPeriodComparison,
  sleepQuality,
  type QualityWindow,
} from '../src/index.js';

if (!process.env.DATABASE_URL || process.env.M1_DISPOSABLE_DB !== '1')
  throw new Error(
    'DB integration tests require DATABASE_URL and M1_DISPOSABLE_DB=1',
  );

const admin = new Pool({ connectionString: process.env.DATABASE_URL });
const writerUrl = new URL(process.env.DATABASE_URL);
writerUrl.username = 'phisys_m2_writer';
writerUrl.password = '';
const readerUrl = new URL(process.env.DATABASE_URL);
readerUrl.username = 'phisys_m2_reader';
readerUrl.password = '';
const verifierUrl = new URL(process.env.DATABASE_URL);
verifierUrl.username = 'phisys_m2_verifier';
verifierUrl.password = '';
const writer = new Pool({ connectionString: writerUrl.toString() });
const reader = new Pool({ connectionString: readerUrl.toString() });
const verifier = new Pool({ connectionString: verifierUrl.toString() });
const personA = uuidv7();
const personB = uuidv7();
const personC = uuidv7();
const personD = uuidv7();
const window: QualityWindow = {
  startDate: '2026-01-01',
  endDateExclusive: '2026-04-01',
  asOfDate: '2026-04-01',
  calculatedAt: '2026-04-01T00:00:00Z',
};

beforeAll(async () => {
  await admin.query(
    "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='phisys_m2_writer') THEN CREATE ROLE phisys_m2_writer LOGIN; END IF; IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='phisys_m2_reader') THEN CREATE ROLE phisys_m2_reader LOGIN; END IF; END $$",
  );
  await admin.query('GRANT phisys_domain TO phisys_m2_writer');
  await admin.query('GRANT phisys_analytics TO phisys_m2_reader');
  await admin.query(
    "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='phisys_m2_verifier') THEN CREATE ROLE phisys_m2_verifier LOGIN; END IF; END $$",
  );
  await admin.query('GRANT phisys_sleep_verifier TO phisys_m2_verifier');
  await admin.query(
    'INSERT INTO identity.person(id) VALUES ($1),($2),($3),($4)',
    [personA, personB, personC, personD],
  );
  for (const record of goldenRecords(personA).filter(
    (item) => item.payload.conceptId === 'sleep_duration',
  ))
    expect((await ingest(writer, record)).state).toBe('imported');
  expect(
    (
      await ingest(writer, {
        ...goldenRecords(personB).find(
          (item) => item.payload.conceptId === 'sleep_duration',
        )!,
        externalRecordId: 'person-b-sleep',
      })
    ).state,
  ).toBe('imported');
  for (const record of goldenRecords(personC).filter(
    (item) =>
      item.payload.conceptId === 'sleep_duration' &&
      (item.payload.effective as { value: string }).value < '2026-02-05',
  )) {
    const date = (record.payload.effective as { value: string }).value;
    expect(
      (
        await ingest(writer, {
          ...record,
          payload: {
            ...record.payload,
            value: {
              kind: 'quantity',
              originalUnit: 'h',
              originalValue:
                date === '2026-01-01'
                  ? 1
                  : date < '2026-01-15'
                    ? 7.5
                    : date < '2026-01-29'
                      ? 8.5
                      : 5,
            },
          },
        })
      ).state,
    ).toBe('imported');
  }
  for (const record of goldenRecords(personD).filter(
    (item) =>
      item.payload.conceptId === 'sleep_duration' &&
      (item.payload.effective as { value: string }).value < '2026-01-15',
  ))
    expect(
      (
        await ingest(writer, {
          ...record,
          eventKey: `step11:${(record.payload.effective as { value: string }).value}`,
          payload: {
            ...record.payload,
            value: { kind: 'quantity', originalValue: 8, originalUnit: 'h' },
          },
        })
      ).state,
    ).toBe('imported');
}, 120_000);

afterAll(async () => {
  await Promise.all([reader.end(), writer.end(), verifier.end(), admin.end()]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const verificationConfig = {
  projectUrl: 'https://verification.example',
  publishableKey: 'sb_publishable_fixture',
};
const verificationIssuer = `${verificationConfig.projectUrl}/auth/v1`;
const verificationService = createSleepVerificationService(
  verifier,
  verificationConfig,
);
function syntheticToken(
  claims: { sub: string; client_id?: string; session_id?: string | null },
  marker = 'fixture',
) {
  const payload = Buffer.from(
    JSON.stringify({ session_id: randomUUID(), ...claims }),
  ).toString('base64url');
  return `synthetic.${payload}.${marker}`;
}

async function verificationOwner() {
  const personId = uuidv7();
  const subject = randomUUID();
  await admin.query('INSERT INTO identity.person(id) VALUES ($1)', [personId]);
  await admin.query(
    'INSERT INTO identity.person_owner(issuer,subject,person_id) VALUES ($1,$2,$3)',
    [verificationIssuer, subject, personId],
  );
  return { personId, subject, token: syntheticToken({ sub: subject }) };
}

function syntheticSupabase(
  subjects: ReadonlyMap<string, string>,
  options: {
    beforeProfile?: (token: string) => Promise<void>;
    authVersion?: string;
    sessionResponse?: (token: string) => Response;
  } = {},
) {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (url, request) => {
      expect(request?.redirect).toBe('error');
      expect(request?.cache).toBe('no-store');
      const headers = new Headers(request?.headers);
      expect(headers.get('apikey')).toBe(verificationConfig.publishableKey);
      expect(headers.get('x-supabase-api-version')).toBe('2024-01-01');
      if (url === `${verificationIssuer}/health`) {
        expect(headers.has('authorization')).toBe(false);
        return Response.json({ version: options.authVersion ?? 'v2.198.0' });
      }
      const token = headers.get('authorization')?.slice('Bearer '.length) ?? '';
      const id = subjects.get(token);
      if (!id) return new Response(null, { status: 401 });
      if (url === `${verificationIssuer}/user/oauth/grants`)
        return (
          options.sessionResponse?.(token) ??
          Response.json(
            { code: 'feature_disabled', message: 'OAuth server is disabled' },
            { status: 404 },
          )
        );
      expect(url).toBe(`${verificationIssuer}/user`);
      await options.beforeProfile?.(token);
      return Response.json({
        id,
        role: 'authenticated',
        is_anonymous: token.endsWith('.anonymous'),
      });
    }),
  );
}

function manualNight(
  personId: string,
  date: string,
  value: number,
  version = 1,
) {
  return manualRecords({
    personId,
    type: 'observation',
    conceptId: 'sleep_duration',
    value,
    unit: 'h',
    version,
    externalRecordId: date,
    eventKey: `manual-sleep:${date}`,
    recordedAt: `${date}T12:00:00.000Z`,
    effective: { kind: 'local_date', value: date },
  })[0]!;
}

async function importManualNight(record: ReturnType<typeof manualNight>) {
  const result = await ingest(writer, record);
  if (result.state !== 'imported' || !result.factId)
    throw new Error('Synthetic Manual sleep fact was not imported');
  return result.factId;
}

const exactRequest = {
  startDate: '2026-01-29',
  endDateExclusive: '2026-02-05',
  asOfDate: '2026-02-05',
};
function syntheticSleepWriter(decimals: number) {
  return createManualSleepWriter(writer, {
    id: `synthetic-hours-${decimals}`,
    version: '1',
    unit: 'h',
    mode: 'decimal_hours',
    step: { numerator: '1', denominator: String(10n ** BigInt(decimals)) },
    maxDigits: 20,
  });
}
const exactWriter = syntheticSleepWriter(16);
function exactNight(
  personId: string,
  day: number,
  valueText: string,
  version = 1,
) {
  const date = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
  return {
    personId,
    externalRecordId: date,
    eventKey: `manual-sleep:${date}`,
    version,
    recordedAt: `${date}T12:00:00.000Z`,
    effective: { kind: 'local_date' as const, value: date },
    type: 'observation' as const,
    conceptId: 'sleep_duration' as const,
    unit: 'h' as const,
    valueText,
  };
}
async function writeExact(
  input: ReturnType<typeof exactNight>,
  write = exactWriter,
) {
  const result = await write(input);
  if (result.state !== 'imported' || !result.factId)
    throw new Error(`Expected a new synthetic exact fact, got ${result.state}`);
  return result.factId;
}
async function confirmExact(token: string, factId: string) {
  const preview = await verificationService.getRevision(token, factId);
  expect(preview.supports[0]?.capture).toBeDefined();
  await verificationService.confirm(token, preview);
  return preview;
}
async function confirmedSeries(
  valueOnDay: (day: number) => string,
  legacyDays: number[] = [],
  write = exactWriter,
) {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const ids: string[] = [];
  for (let day = 1; day <= 35; day++) {
    const input = exactNight(owner.personId, day, valueOnDay(day));
    const id = legacyDays.includes(day)
      ? await importManualNight(
          manualNight(
            owner.personId,
            input.effective.value,
            Number(input.valueText),
          ),
        )
      : await writeExact(input, write);
    if (legacyDays.includes(day)) {
      const preview = await verificationService.getRevision(owner.token, id);
      await verificationService.confirm(owner.token, preview);
    } else await confirmExact(owner.token, id);
    ids.push(id);
  }
  return { ...owner, ids };
}

test.each([1, -1])(
  'DB exact median distinguishes two originals with the same Number, sign %i',
  async (sign) => {
    const current = [
      '8.25',
      '8.25',
      '8.25',
      '8.5000000000000000',
      '8.75',
      '8.75',
      '8.75',
    ];
    const owner = await confirmedSeries((day) =>
      day > 28
        ? current[day - 29]!
        : day > 21
          ? sign > 0
            ? '8'
            : '9'
          : sign > 0
            ? '7'
            : '10',
    );
    const evaluate = () =>
      sleepMeaningfulness(reader, owner.personId, exactRequest);
    const initial = await evaluate();
    expect(initial).toMatchObject({
      status: 'held',
      reasonCodes: ['promotion_policy_unavailable'],
      knowledgeAsOf: 'unavailable',
      diff: {
        status: 'numeric_changed',
        deltaHours: sign * 0.5,
        qualityStatus: 'sufficient',
        calculatedAt: initial.calculatedAt,
      },
      magnitude: {
        status: 'at_or_above',
        reasonCode: 'threshold_met',
        thresholdSeconds: 1800,
        calculatedAt: initial.calculatedAt,
        deltaSeconds: { numerator: String(sign * 1800), denominator: '1' },
      },
      persistence: {
        status: 'pattern_observed',
        calculatedAt: initial.calculatedAt,
      },
    });
    expect(initial.magnitude.current?.facts.map((f) => f.factId)).toEqual(
      owner.ids.slice(28).sort(),
    );
    expect(
      initial.magnitude.current?.facts.every((f) =>
        f.supports.every(
          (s) =>
            s.rawId &&
            s.sourceId &&
            s.connectorId === 'manual' &&
            s.transformation &&
            s.version === 1 &&
            s.capture.profile.unit === 'h',
        ),
      ),
    ).toBe(true);
    const stale = await verificationService.getRevision(
      owner.token,
      owner.ids[31]!,
    );
    const central = sign > 0 ? '8.4999999999999999' : '8.5000000000000001';
    const newId = await writeExact(exactNight(owner.personId, 32, central, 2));
    expect(newId).not.toBe(stale.factId);
    await expect(
      verificationService.confirm(owner.token, stale),
    ).rejects.toMatchObject({ code: 'revision_unavailable' });
    const limited = await evaluate();
    expect(limited).toMatchObject({
      status: 'held',
      diff: { deltaHours: sign * 0.5, qualityStatus: 'limited' },
      magnitude: {
        status: 'unavailable',
        reasonCode: 'input_gate_closed',
        deltaSeconds: null,
      },
    });
    await confirmExact(owner.token, newId);
    const corrected = await evaluate();
    expect(corrected).toMatchObject({
      status: 'held',
      diff: { deltaHours: sign * 0.5, qualityStatus: 'sufficient' },
      magnitude: {
        status: 'below',
        reasonCode: 'below_threshold',
        deltaSeconds: {
          numerator: String(BigInt(sign) * 44999999999999991n),
          denominator: '25000000000000',
        },
      },
    });
    expect(corrected.magnitude.inputFingerprint).not.toBe(
      initial.magnitude.inputFingerprint,
    );
  },
  60_000,
);

test.each([
  ['7', '7.7000000', '8.1999999', 'below', '44999991', '25000'],
  ['7', '7.7000000', '8.2000000', 'at_or_above', '1800', '1'],
  ['7', '7.7000000', '8.2000001', 'at_or_above', '45000009', '25000'],
  ['9', '8.2000000', '7.7000001', 'below', '-44999991', '25000'],
  ['9', '8.2000000', '7.7000000', 'at_or_above', '-1800', '1'],
  ['9', '8.2000000', '7.6999999', 'at_or_above', '-45000009', '25000'],
] as const)(
  'DB exact seconds on decimal input H=%s P=%s C=%s',
  async (history, previous, current, status, numerator, denominator) => {
    const owner = await confirmedSeries(
      (day) => (day > 28 ? current : day > 21 ? previous : history),
      [],
      syntheticSleepWriter(7),
    );
    const decision = await sleepMeaningfulness(
      reader,
      owner.personId,
      exactRequest,
    );
    expect(decision).toMatchObject({
      status: 'held',
      diff: {
        status: 'numeric_changed',
        deltaHours: Number(current) - Number(previous),
        qualityStatus: 'sufficient',
      },
      persistence: { status: 'pattern_observed' },
      magnitude: {
        status,
        reasonCode: status === 'below' ? 'below_threshold' : 'threshold_met',
        deltaSeconds: { numerator, denominator },
      },
    });
  },
  60_000,
);

test('DB persistence, reference coverage and a missing current date keep magnitude unavailable', async () => {
  const owner = await confirmedSeries((day) =>
    day > 28 && day % 2 === 1 ? '7' : '8',
  );
  const evaluate = () =>
    sleepMeaningfulness(reader, owner.personId, exactRequest);
  const isolated = await evaluate();
  expect(isolated).toMatchObject({
    status: 'held',
    diff: { deltaHours: -1, qualityStatus: 'sufficient' },
    persistence: { reasonCode: 'persistence_run_not_observed' },
    magnitude: { status: 'unavailable', reasonCode: 'input_gate_closed' },
  });
  const remove = async (day: number) => {
    const { personId, externalRecordId, eventKey, recordedAt, effective } =
      exactNight(owner.personId, day, '8');
    const [tombstone] = manualRecords({
      personId,
      externalRecordId,
      eventKey,
      recordedAt,
      effective,
      type: 'delete',
      recordType: 'single',
      version: 2,
    });
    expect((await ingest(writer, tombstone!)).state).toBe('imported');
  };
  for (let day = 1; day <= 8; day++) await remove(day);
  const sparse = await evaluate();
  expect(sparse.reasonCodes).toContain('baseline_insufficient_coverage');
  expect(sparse).toMatchObject({
    status: 'held',
    persistence: { reasonCode: 'persistence_reference_coverage_insufficient' },
    magnitude: { status: 'unavailable', reasonCode: 'input_gate_closed' },
  });
  await remove(29);
  expect(await evaluate()).toMatchObject({
    status: 'held',
    persistence: { reasonCode: 'persistence_current_coverage_insufficient' },
    magnitude: {
      status: 'unavailable',
      reasonCode: 'input_gate_closed',
      deltaSeconds: null,
    },
  });
}, 60_000);

test.each([
  ['6.5', '7', 'toward_from_below', 1800],
  ['9.5', '9', 'toward_from_above', -1800],
  ['7.5', '8.5', 'crossed', 3600],
  ['7.5', '8', 'reached', null],
] as const)(
  'DB compares %s → %s to the same exact 28-date baseline',
  async (previous, current, direction, seconds) => {
    const owner = await confirmedSeries((day) =>
      day > 28 ? current : day > 21 ? previous : '8',
    );
    const decision = await sleepMeaningfulness(
      reader,
      owner.personId,
      exactRequest,
    );
    expect(decision).toMatchObject({
      status: 'held',
      knowledgeAsOf: 'unavailable',
      baselineDirection: {
        status: direction,
        baselineSeconds: { numerator: '28800', denominator: '1' },
        calculatedAt: decision.calculatedAt,
      },
      persistence: {
        status: seconds === null ? 'pattern_not_observed' : 'pattern_observed',
      },
      magnitude:
        seconds === null
          ? {
              status: 'unavailable',
              reasonCode: 'input_gate_closed',
              deltaSeconds: null,
            }
          : {
              status: 'at_or_above',
              deltaSeconds: { numerator: String(seconds), denominator: '1' },
            },
    });
    expect(
      decision.baselineDirection.reference?.facts.map((f) => f.factId),
    ).toEqual(owner.ids.slice(0, 28).sort());
  },
  60_000,
);

test('DB legacy proof is unavailable at its own window; explicit re-entry binds a new revision', async () => {
  const owner = await confirmedSeries(
    (day) => (day > 28 ? '7' : day > 21 ? '6.5' : '8'),
    [1, 32],
  );
  const evaluate = () =>
    sleepMeaningfulness(reader, owner.personId, exactRequest);
  const legacy = await evaluate();
  expect(legacy).toMatchObject({
    status: 'held',
    diff: { deltaHours: 0.5, qualityStatus: 'sufficient' },
    magnitude: {
      status: 'unavailable',
      reasonCode: 'missing_precision_evidence',
    },
    baselineDirection: {
      status: 'unavailable',
      reasonCode: 'missing_precision_evidence',
    },
  });
  const old = await verificationService.getRevision(
    owner.token,
    owner.ids[31]!,
  );
  await verificationService.confirm(owner.token, old);
  expect((await evaluate()).magnitude.status).toBe('unavailable');
  const replacing = await writeExact(exactNight(owner.personId, 32, '7', 2));
  await expect(
    verificationService.confirm(owner.token, old),
  ).rejects.toMatchObject({ code: 'revision_unavailable' });
  await confirmExact(owner.token, replacing);
  const corrected = await evaluate();
  expect(corrected).toMatchObject({
    status: 'held',
    diff: { deltaHours: 0.5 },
    magnitude: { status: 'at_or_above' },
    baselineDirection: {
      status: 'unavailable',
      reasonCode: 'missing_precision_evidence',
    },
  });
  await confirmExact(
    owner.token,
    await writeExact(exactNight(owner.personId, 1, '8', 2)),
  );
  // Count the queries of the actual reader transaction, including its person and date binds.
  const db = await reader.connect();
  const trace = vi.spyOn(db, 'query');
  const pinned = { connect: async () => db } as unknown as Pool;
  const exact = await sleepMeaningfulness(pinned, owner.personId, exactRequest);
  const calls = trace.mock.calls.map((c) => [c[0] as string, c[1]]);
  trace.mockRestore();
  expect(calls).toEqual([
    ['BEGIN READ ONLY', undefined],
    [
      expect.stringContaining('FROM pg_catalog.pg_policies'),
      ['person_scope_analytics'],
    ],
    ["SELECT pg_catalog.set_config('role', $1, true)", ['phisys_analytics']],
    ["SELECT set_config('app.person_id', $1, true)", [owner.personId]],
    [
      expect.stringContaining('FROM health.fact f'),
      [owner.personId, '2026-01-01', '2026-02-05'],
    ],
    ['COMMIT', undefined],
  ]);
  expect(exact).toMatchObject({
    status: 'held',
    knowledgeAsOf: 'unavailable',
    baselineDirection: { status: 'toward_from_below' },
    magnitude: { status: 'at_or_above', calculatedAt: exact.calculatedAt },
    diff: { calculatedAt: exact.calculatedAt },
  });
  const again = await evaluate();
  expect(again.magnitude.inputFingerprint).toBe(
    exact.magnitude.inputFingerprint,
  );
}, 60_000);

test('DB an equal-value profile correction cannot bypass an unresolved sleep conflict', async () => {
  const owner = await confirmedSeries((day) =>
    day > 28 ? '7' : day > 21 ? '6.5' : '8',
  );
  const evaluate = () =>
    sleepMeaningfulness(reader, owner.personId, exactRequest);
  await expect(evaluate()).resolves.toMatchObject({
    status: 'held',
    diff: { deltaHours: 0.5, qualityStatus: 'sufficient' },
    magnitude: { status: 'at_or_above' },
  });
  const disputed = exactNight(owner.personId, 32, '7');
  await expect(
    exactWriter({
      ...disputed,
      externalRecordId: 'disputed-entry',
      valueText: '4',
    }),
  ).resolves.toMatchObject({ state: 'needs_review', reason: 'value_conflict' });
  const revised = await syntheticSleepWriter(1)({ ...disputed, version: 2 });
  expect(revised.state).toBe('duplicate');
  const [current] = await readCurrentSleepFacts(
    reader,
    owner.personId,
    disputed.effective.value,
    '2026-02-02',
  );
  expect(current).toMatchObject({
    id: owner.ids[31],
    value: { canonicalValue: 7 },
    has_unresolved_conflict: true,
    verification: 'unverified',
    precision: { status: 'unavailable', reason: 'support_mismatch' },
  });
  const preview = await verificationService.getRevision(
    owner.token,
    current!.id,
  );
  expect(preview.supports).toContainEqual(
    expect.objectContaining({
      rawId: revised.rawId,
      capture: expect.objectContaining({
        profile: expect.objectContaining({ id: 'synthetic-hours-1' }),
      }),
    }),
  );
  await expect(
    verificationService.confirm(owner.token, preview),
  ).rejects.toMatchObject({
    code: 'revision_unavailable',
  });
  await expect(evaluate()).resolves.toMatchObject({
    status: 'held',
    magnitude: { status: 'unavailable', deltaSeconds: null },
  });
}, 60_000);

test('DB exact Manual re-entry after mixed legacy supports permits a fresh confirmation', async () => {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const input = exactNight(owner.personId, 1, '8.5');
  const a = manualNight(owner.personId, input.effective.value, 8.5);
  const b = { ...a, externalRecordId: 'second-legacy-entry' };
  await importManualNight(a);
  const second = await ingest(writer, b);
  expect(second.state).toBe('duplicate');
  const v2 = await exactWriter({ ...input, version: 2 });
  expect(v2.state).toBe('duplicate');
  const read = () =>
    readCurrentSleepFacts(
      reader,
      owner.personId,
      input.effective.value,
      '2026-01-02',
    );
  const [mixed] = await read();
  expect(mixed).toMatchObject({
    supports: expect.arrayContaining([
      expect.objectContaining({ rawId: second.rawId, version: 1 }),
      expect.objectContaining({ rawId: v2.rawId, version: 2 }),
    ]),
    precision: { status: 'unavailable' },
  });
  await expect(
    ingest(writer, { ...b, version: 2, operation: 'delete', payload: {} }),
  ).resolves.toMatchObject({ state: 'imported' });
  const [before] = await read();
  const old = await verificationService.getRevision(owner.token, before!.id);
  const v3 = await exactWriter({ ...input, version: 3 });
  expect(v3.state).toBe('imported');
  await expect(
    verificationService.confirm(owner.token, old),
  ).rejects.toMatchObject({
    code: expect.stringMatching(/^(stale_revision|revision_unavailable)$/),
  });
  const [current] = await read();
  expect(current!.id).not.toBe(before!.id);
  expect(current).toMatchObject({
    verification: 'unverified',
    precision: { status: 'unavailable' },
  });
  const preview = await verificationService.getRevision(
    owner.token,
    current!.id,
  );
  await expect(
    verificationService.confirm(owner.token, preview),
  ).resolves.toEqual({
    verification: 'user_verified',
  });
  const [verified] = await read();
  expect(verified).toMatchObject({
    verification: 'user_verified',
    supports: [{ connectorId: 'manual', rawId: v3.rawId, version: 3 }],
    precision: {
      status: 'verified',
      captures: [
        {
          rawId: v3.rawId,
          capture: { original: { valueText: '8.5' } },
        },
      ],
    },
  });
});

test('DB owner review: a same-Number exact correction preserves the live dispute', async () => {
  const owner = await confirmedSeries(
    (day) => (day > 28 ? '7' : day > 21 ? '6.5' : '8'),
    [],
    syntheticSleepWriter(1),
  );
  const evaluate = () =>
    sleepMeaningfulness(reader, owner.personId, exactRequest);
  await expect(evaluate()).resolves.toMatchObject({
    status: 'held',
    diff: { deltaHours: 0.5, qualityStatus: 'sufficient' },
    magnitude: { status: 'at_or_above' },
  });
  const disputed = await exactWriter({
    ...exactNight(owner.personId, 32, '4'),
    externalRecordId: 'independent-dispute',
  });
  expect(disputed).toMatchObject({
    state: 'needs_review',
    reason: 'value_conflict',
  });

  const correction = exactNight(owner.personId, 32, '7.0000000000000001', 2);
  expect(Number(correction.valueText)).toBe(7);
  const corrected = await exactWriter(correction);
  expect(corrected).toMatchObject({
    state: 'needs_review',
    reason: 'value_conflict',
  });
  const stored = await admin.query(
    `SELECT version, payload#>>'{payload,manualSleepCapture,original,valueText}' AS original
       FROM source.raw_record WHERE person_id=$1 AND id=$2`,
    [owner.personId, corrected.rawId],
  );
  expect(stored.rows).toEqual([{ version: 2, original: correction.valueText }]);

  const read = () =>
    readCurrentSleepFacts(
      reader,
      owner.personId,
      correction.effective.value,
      '2026-02-02',
    );
  const current = await read();
  expect(current).toMatchObject([
    {
      id: owner.ids[31],
      value: { canonicalValue: 7 },
      has_unresolved_conflict: true,
      precision: { status: 'unavailable', reason: 'support_mismatch' },
    },
  ]);
  const factId = current[0]!.id;
  const conflict = await admin.query(
    `SELECT 1 FROM health.conflict WHERE person_id=$1 AND existing_fact_id=$2
       AND incoming_raw_id=$3 AND state='unresolved' AND type='value_conflict'`,
    [owner.personId, factId, disputed.rawId],
  );
  expect(conflict.rowCount).toBe(1);
  const preview = await verificationService.getRevision(owner.token, factId);
  expect(preview.supports.map(({ rawId }) => rawId)).not.toContain(
    corrected.rawId,
  );
  await expect(
    verificationService.confirm(owner.token, preview),
  ).rejects.toMatchObject({
    code: 'revision_unavailable',
  });
  const blocked = await evaluate();
  expect(blocked).toMatchObject({
    status: 'held',
    magnitude: { status: 'unavailable', deltaSeconds: null },
  });
  expect(blocked.diff.qualityStatus).not.toBe('sufficient');
  await expect(
    ingest(writer, {
      ...manualNight(owner.personId, correction.effective.value, 7, 3),
      operation: 'delete',
      payload: {},
    }),
  ).resolves.toMatchObject({ state: 'imported' });
  await expect(
    exactWriter({ ...correction, version: 4 }),
  ).resolves.toMatchObject({
    state: 'needs_review',
    reason: 'value_conflict',
  });
  await expect(read()).resolves.toEqual([]);
}, 60_000);

test('DB owner review: withdrawing the selected external support uses the actual survivor', async () => {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const input = exactNight(owner.personId, 1, '8.5');
  const date = input.effective.value;
  const factId = await writeExact(input);
  const manual = manualNight(owner.personId, date, 8.5);
  const external = [
    {
      connectorId: 'synthetic-external-b',
      externalRecordId: 'b',
      hours: 8.500000000000002,
    },
    {
      connectorId: 'synthetic-external-c',
      externalRecordId: 'c',
      hours: 8.499999999999998,
    },
  ].map(({ hours, ...identity }) => ({
    hours,
    record: { ...manualNight(owner.personId, date, hours), ...identity },
  }));
  const supports = [];
  for (const { hours, record } of external) {
    const result = await ingest(writer, record);
    expect(result.state).toBe('duplicate');
    supports.push({ hours, record, rawId: result.rawId });
  }
  const read = () =>
    readCurrentSleepFacts(reader, owner.personId, date, '2026-01-02');
  const withdraw = (record: typeof manual) =>
    ingest(writer, { ...record, version: 2, operation: 'delete', payload: {} });
  await expect(withdraw(manual)).resolves.toMatchObject({ state: 'imported' });

  const [bridged] = await read();
  const chosen = supports.find(
    ({ hours }) =>
      (bridged?.value as { canonicalValue: number } | undefined)
        ?.canonicalValue === hours,
  );
  const survivor = supports.find((support) => support !== chosen);
  if (!chosen || !survivor)
    throw new Error('Expected one of the external values to be selected');
  const source = await admin.query<{ id: string }>(
    `SELECT s.id FROM source.raw_record r
       JOIN source.record sr ON sr.person_id=r.person_id AND sr.id=r.record_id
       JOIN source.source s ON s.person_id=sr.person_id AND s.id=sr.source_id
       WHERE r.person_id=$1 AND r.id=$2 AND s.connector_id=$3 AND sr.external_record_id=$4`,
    [
      owner.personId,
      survivor.rawId,
      survivor.record.connectorId,
      survivor.record.externalRecordId,
    ],
  );
  expect(source.rows).toEqual([{ id: expect.any(String) }]);
  await expect(withdraw(chosen.record)).resolves.toMatchObject({
    state: 'imported',
  });
  const activeSupport = {
    rawId: survivor.rawId,
    sourceId: source.rows[0]!.id,
    connectorId: survivor.record.connectorId,
    version: 1,
    transformation: 'm1-map-v1',
  };
  const survivingValue = {
    originalValue: survivor.hours,
    canonicalValue: survivor.hours,
  };
  const current = await read();
  expect(current).toMatchObject([
    {
      id: factId,
      value: survivingValue,
      epistemic: 'source_recorded',
      verification: 'unverified',
      has_unresolved_conflict: false,
      supports: [activeSupport],
    },
  ]);
  await expect(
    verificationService.getRevision(owner.token, factId),
  ).rejects.toMatchObject({
    code: 'revision_unavailable',
  });
  const returned = await exactWriter({
    ...input,
    version: 3,
    valueText: String(survivor.hours),
  });
  expect(returned.state).toBe('duplicate');
  const mixed = await read();
  expect(mixed).toMatchObject([
    {
      id: factId,
      value: survivingValue,
      has_unresolved_conflict: false,
      supports: expect.arrayContaining([
        activeSupport,
        expect.objectContaining({
          connectorId: 'manual',
          rawId: returned.rawId,
          version: 3,
        }),
      ]),
      precision: { status: 'unavailable' },
    },
  ]);
  expect(mixed[0]!.supports).toHaveLength(2);
});

test('DB owner review: removing external support restores ordinary Manual verification with legacy evidence', async () => {
  for (const first of ['external', 'manual']) {
    const owner = await verificationOwner();
    syntheticSupabase(new Map([[owner.token, owner.subject]]));
    const input = exactNight(owner.personId, 1, '8.5');
    const date = input.effective.value;
    const external = {
      ...manualNight(owner.personId, date, 8.500000000000002),
      connectorId: 'synthetic-external',
      externalRecordId: 'external-entry',
    };
    const legacy = {
      ...manualNight(owner.personId, date, 8.5),
      externalRecordId: 'legacy-entry',
    };
    const initial =
      first === 'external'
        ? await ingest(writer, external)
        : await exactWriter(input);
    if (initial.state !== 'imported' || !initial.factId)
      throw new Error(`Expected a synthetic sleep fact with ${first} first`);
    const added =
      first === 'external'
        ? await exactWriter(input)
        : await ingest(writer, external);
    const legacySupport = await ingest(writer, legacy);
    expect(added.state).toBe('duplicate');
    expect(legacySupport.state).toBe('duplicate');
    await expect(
      verificationService.getRevision(owner.token, initial.factId),
    ).rejects.toMatchObject({
      code: 'revision_unavailable',
    });
    await expect(
      ingest(writer, {
        ...external,
        version: 2,
        operation: 'delete',
        payload: {},
      }),
    ).resolves.toMatchObject({ state: 'imported' });

    const read = () =>
      readCurrentSleepFacts(reader, owner.personId, date, '2026-01-02');
    const current = await read();
    expect(current, `${first} first`).toMatchObject([
      {
        id: initial.factId,
        epistemic: 'user_reported',
        value: { originalValue: 8.5, canonicalValue: 8.5 },
        verification: 'unverified',
        has_unresolved_conflict: false,
        supports: expect.arrayContaining([
          expect.objectContaining({
            connectorId: 'manual',
            rawId: first === 'external' ? added.rawId : initial.rawId,
            version: 1,
          }),
          expect.objectContaining({
            connectorId: 'manual',
            rawId: legacySupport.rawId,
            version: 1,
          }),
        ]),
      },
    ]);
    expect(current[0]!.supports).toHaveLength(2);
    const preview = await verificationService.getRevision(
      owner.token,
      initial.factId,
    );
    await expect(
      verificationService.confirm(owner.token, preview),
    ).resolves.toEqual({
      verification: 'user_verified',
    });
    expect(await read()).toMatchObject([
      {
        verification: 'user_verified',
        precision: {
          status: 'unavailable',
          reason: 'missing_precision_evidence',
        },
      },
    ]);
  }
});

test.each(['external', 'manual'] as const)(
  'DB exact Manual support becomes verifiable after removing the external source, %s first',
  async (first) => {
    const owner = await verificationOwner();
    syntheticSupabase(new Map([[owner.token, owner.subject]]));
    const input = exactNight(owner.personId, 1, '8.5');
    const externalHours = 8.500000000000002;
    const external = {
      ...manualNight(owner.personId, input.effective.value, externalHours),
      connectorId: 'synthetic-external',
    };
    const read = () =>
      readCurrentSleepFacts(
        reader,
        owner.personId,
        input.effective.value,
        '2026-01-02',
      );
    const initial =
      first === 'manual'
        ? await exactWriter(input)
        : await ingest(writer, external);
    if (initial.state !== 'imported' || !initial.factId)
      throw new Error('Expected the initial synthetic sleep fact');
    const old =
      first === 'manual'
        ? await confirmExact(owner.token, initial.factId)
        : undefined;
    const added =
      first === 'manual'
        ? await ingest(writer, external)
        : await exactWriter(input);
    expect(added.state).toBe('duplicate');
    const manualRawId = first === 'manual' ? initial.rawId : added.rawId;
    const [mixed] = await read();
    expect(mixed).toMatchObject({
      id: initial.factId,
      value: {
        canonicalValue: first === 'manual' ? 8.5 : externalHours,
        manualSleepCaptures: [{ rawId: manualRawId }],
      },
      verification: 'unverified',
      precision: { status: 'unavailable' },
    });
    expect(
      mixed!.supports.map(({ connectorId }) => connectorId).sort(),
    ).toEqual(['manual', 'synthetic-external']);
    await expect(
      verificationService.getRevision(owner.token, mixed!.id),
    ).rejects.toMatchObject({
      code: 'revision_unavailable',
    });
    await expect(
      ingest(writer, {
        ...external,
        version: 2,
        operation: 'delete',
        payload: {},
      }),
    ).resolves.toMatchObject({ state: 'imported' });
    const [remaining] = await read();
    expect(remaining).toMatchObject({
      id: initial.factId,
      epistemic: 'user_reported',
      value: { canonicalValue: 8.5, originalValue: 8.5 },
      verification: 'unverified',
      supports: [{ connectorId: 'manual', rawId: manualRawId, version: 1 }],
      precision: { status: 'unavailable' },
    });
    const lineage = await admin.query(
      'SELECT origin_raw_id FROM health.fact WHERE person_id=$1 AND id=$2',
      [owner.personId, remaining!.id],
    );
    expect(lineage.rows).toEqual([{ origin_raw_id: initial.rawId }]);
    if (old) {
      await expect(
        verificationService.confirm(owner.token, old),
      ).rejects.toMatchObject({
        code: expect.stringMatching(/^(stale_revision|revision_unavailable)$/),
      });
    }
    const fresh = await confirmExact(owner.token, remaining!.id);
    const [verified] = await read();
    expect(verified).toMatchObject({
      verification: 'user_verified',
      precision: {
        status: 'verified',
        factId: fresh.factId,
        revisionFingerprint: fresh.revision,
        seconds: { numerator: '30600', denominator: '1' },
        captures: [
          { rawId: manualRawId, capture: { original: { valueText: '8.5' } } },
        ],
      },
    });
    const returned = await ingest(writer, { ...external, version: 3 });
    expect(returned.state).toBe('duplicate');
    await expect(
      ingest(writer, {
        ...manualNight(owner.personId, input.effective.value, 8.5, 2),
        operation: 'delete',
        payload: {},
      }),
    ).resolves.toMatchObject({ state: 'imported' });
    const [externalOnly] = await read();
    expect(externalOnly).toMatchObject({
      id: initial.factId,
      epistemic: 'source_recorded',
      verification: 'unverified',
      value: { canonicalValue: externalHours, originalValue: externalHours },
      supports: [
        {
          rawId: returned.rawId,
          connectorId: 'synthetic-external',
          version: 3,
        },
      ],
      precision: { status: 'unavailable' },
    });
    expect(externalOnly!.value).not.toHaveProperty('manualSleepCaptures');
    await expect(
      verificationService.getRevision(owner.token, initial.factId),
    ).rejects.toMatchObject({ code: 'revision_unavailable' });
  },
);

test('DB reader requires a matching current exact confirmation, digest and live supports', async () => {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const original = exactNight(owner.personId, 1, '8.5');
  const factId = await writeExact(original);
  const proof = async () =>
    (
      await readCurrentSleepFacts(
        reader,
        owner.personId,
        '2026-01-01',
        '2026-01-02',
      )
    )[0]?.precision;
  const adminStatus = (status: string) =>
    admin.query('UPDATE health.fact SET verification=$2 WHERE id=$1', [
      factId,
      status,
    ]);
  await adminStatus('user_verified');
  expect(await proof()).toMatchObject({
    status: 'unavailable',
    reason: 'revision_unconfirmed',
  });
  await adminStatus('unverified');
  await confirmExact(owner.token, factId);
  const first = await proof();
  expect(first).toMatchObject({
    status: 'verified',
    captures: [{ capture: { original: { valueText: '8.5' } } }],
  });
  const old = await verificationService.getRevision(owner.token, factId);
  const fine = syntheticSleepWriter(1);
  const extra = { ...original, externalRecordId: 'independent-entry' };
  expect((await fine(extra)).state).toBe('duplicate');
  expect(await proof()).toMatchObject({
    status: 'unavailable',
    reason: 'revision_unconfirmed',
  });
  await expect(
    verificationService.confirm(owner.token, old),
  ).rejects.toMatchObject({ code: 'stale_revision' });
  await confirmExact(owner.token, factId);
  const both = await proof();
  if (both?.status !== 'verified')
    throw new Error('Expected current confirmed supports');
  expect(
    both.captures.map((s) => s.capture.profile.step.denominator).sort(),
  ).toEqual(['10', '10000000000000000']);
  expect((await fine(extra)).state).toBe('duplicate');
  expect(await proof()).toEqual(both);
  await ingest(
    writer,
    manualRecords({
      personId: owner.personId,
      externalRecordId: extra.externalRecordId,
      eventKey: extra.eventKey,
      effective: extra.effective,
      recordedAt: extra.recordedAt,
      type: 'delete',
      recordType: 'single',
      version: 2,
    })[0]!,
  );
  await confirmExact(owner.token, factId);
  const restored = await proof();
  if (first?.status !== 'verified' || restored?.status !== 'verified')
    throw new Error('Expected a restored confirmation');
  expect(restored.captures).toEqual(first.captures);
  expect(restored.fromRevision).not.toBe(first.fromRevision);
  expect(restored.digest).not.toBe(first.digest);
  // A syntactically valid change to the stored original must invalidate the extant digest.
  await admin.query(
    `UPDATE health.fact SET value=jsonb_set(value,'{manualSleepCaptures,0,capture,original,valueText}',to_jsonb('8.50'::text)) WHERE id=$1`,
    [factId],
  );
  expect(await proof()).toMatchObject({
    status: 'unavailable',
    reason: 'support_mismatch',
  });
});

test('DB queued exact confirm rechecks the generation after a support change owns the row lock', async () => {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const input = exactNight(owner.personId, 1, '8');
  const factId = await writeExact(input);
  const stale = await verificationService.getRevision(owner.token, factId);
  const lock = await admin.connect();
  const waitForLock = (role: string) =>
    vi.waitFor(
      async () => {
        const waiters = await admin.query(
          'SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND cardinality(pg_blocking_pids(pid))>0',
          [role],
        );
        expect(waiters.rowCount).toBe(1);
      },
      { timeout: 5000, interval: 20 },
    );
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM health.fact WHERE id=$1 FOR UPDATE', [
      factId,
    ]);
    const adding = Promise.allSettled([
      exactWriter({ ...input, externalRecordId: 'second-support' }),
    ]);
    await waitForLock(writerUrl.username);
    const confirming = Promise.allSettled([
      verificationService.confirm(owner.token, stale),
    ]);
    await waitForLock(verifierUrl.username);
    await lock.query('COMMIT');
    expect(await adding).toMatchObject([
      { status: 'fulfilled', value: { state: 'duplicate' } },
    ]);
    expect(await confirming).toMatchObject([
      { status: 'rejected', reason: { code: 'stale_revision' } },
    ]);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  expect(
    (
      await admin.query(
        'SELECT 1 FROM health.sleep_verification_event WHERE fact_id=$1',
        [factId],
      )
    ).rowCount,
  ).toBe(0);
  await confirmExact(owner.token, factId);
  const current = await verificationService.getRevision(owner.token, factId);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      verificationService.revoke(owner.token, current),
    ).resolves.toEqual({ verification: 'unverified' });
  }
  expect(
    (
      await readCurrentSleepFacts(
        reader,
        owner.personId,
        '2026-01-01',
        '2026-01-02',
      )
    )[0]?.precision,
  ).toMatchObject({ status: 'unavailable', reason: 'revision_unconfirmed' });
});

test('DB Manual verification resolves an active verified owner and serializes retries and revoke', async () => {
  const a = await verificationOwner();
  const b = await verificationOwner();
  const anonymous = syntheticToken({ sub: a.subject }, 'anonymous');
  const unboundSubject = randomUUID();
  const unbound = syntheticToken({ sub: unboundSubject });
  syntheticSupabase(
    new Map([
      [a.token, a.subject],
      [b.token, b.subject],
      [anonymous, a.subject],
      [unbound, unboundSubject],
    ]),
  );
  const factId = await importManualNight(
    manualNight(a.personId, '2026-01-01', 8),
  );
  const preview = await verificationService.getRevision(a.token, factId);
  expect(preview).toMatchObject({
    value: { canonicalValue: 8, canonicalUnit: 'h' },
    effective: { kind: 'local_date', value: '2026-01-01' },
    verification: 'unverified',
    supports: [{ connectorId: 'manual', version: 1 }],
  });

  const suppliedOwner = {
    ...preview,
    personId: a.personId,
    actorId: a.subject,
  };
  await expect(
    verificationService.confirm(b.token, suppliedOwner),
  ).rejects.toMatchObject({ code: 'revision_unavailable' });
  await expect(
    verificationService.confirm('synthetic.fixture.rejected', preview),
  ).rejects.toMatchObject({ code: 'authentication_required' });
  await expect(
    verificationService.confirm(anonymous, preview),
  ).rejects.toMatchObject({ code: 'authentication_required' });
  await expect(
    verificationService.confirm(unbound, preview),
  ).rejects.toMatchObject({ code: 'owner_binding_unavailable' });

  // The DB role cannot change even its own link or read payload.
  const db = await verifier.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE phisys_sleep_verifier');
    await db.query(
      "SELECT set_config('app.verification_issuer',$1,true), set_config('app.verification_subject',$2,true)",
      [verificationIssuer, a.subject],
    );
    expect(
      (await db.query('SELECT person_id FROM identity.person_owner')).rows,
    ).toEqual([{ person_id: a.personId }]);
    expect(
      (
        await db.query(
          "SELECT has_column_privilege(current_user, 'source.raw_record', 'payload', 'SELECT') AS allowed",
        )
      ).rows[0]?.allowed,
    ).toBe(false);
    await expect(
      db.query(
        'UPDATE identity.person_owner SET disabled_at=clock_timestamp()',
      ),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
  const sameConfirmation = await Promise.all([
    verificationService.confirm(a.token, preview),
    verificationService.confirm(a.token, preview),
  ]);
  expect(sameConfirmation).toEqual([
    { verification: 'user_verified' },
    { verification: 'user_verified' },
  ]);
  const confirmed = await verificationService.getRevision(a.token, factId);
  await expect(
    verificationService.revoke(b.token, confirmed),
  ).rejects.toMatchObject({ code: 'revision_unavailable' });
  await expect(verificationService.revoke(a.token, confirmed)).resolves.toEqual(
    { verification: 'unverified' },
  );
  await expect(verificationService.revoke(a.token, confirmed)).resolves.toEqual(
    { verification: 'unverified' },
  );
  await expect(
    verificationService.confirm(a.token, preview),
  ).rejects.toMatchObject({ code: 'stale_revision' });
  const revoked = await verificationService.getRevision(a.token, factId);
  await admin.query(
    'UPDATE identity.person_owner SET disabled_at=clock_timestamp() WHERE person_id=$1',
    [a.personId],
  );
  for (const action of [
    verificationService.confirm,
    verificationService.revoke,
  ])
    await expect(action(a.token, revoked)).rejects.toMatchObject({
      code: 'owner_binding_unavailable',
    });
  expect(
    (
      await admin.query(
        `SELECT action, issuer, subject, supports, policy_version FROM health.sleep_verification_event
     WHERE person_id=$1 ORDER BY from_revision`,
        [a.personId],
      )
    ).rows,
  ).toEqual(
    ['confirm', 'revoke'].map((action) => ({
      action,
      issuer: verificationIssuer,
      subject: a.subject,
      supports: preview.supports,
      policy_version: 'manual-sleep-verification-v1',
    })),
  );
});

test('DB Manual verification rejects a delegated token before opening a DB connection', async () => {
  const owner = await verificationOwner();
  const delegated = syntheticToken({
    sub: owner.subject,
    client_id: randomUUID(),
  });
  const mismatched = syntheticToken({ sub: randomUUID() });
  syntheticSupabase(
    new Map([
      [owner.token, owner.subject],
      [delegated, owner.subject],
      [mismatched, owner.subject],
    ]),
  );
  const factId = await importManualNight(
    manualNight(owner.personId, '2026-01-01', 8),
  );
  const preview = await verificationService.getRevision(owner.token, factId);
  const connect = vi.spyOn(verifier, 'connect');

  await expect(
    verificationService.getRevision(delegated, factId),
  ).rejects.toMatchObject({ code: 'authentication_required' });
  for (const action of [
    verificationService.confirm,
    verificationService.revoke,
  ]) {
    for (const token of [delegated, mismatched])
      await expect(action(token, preview)).rejects.toMatchObject({
        code: 'authentication_required',
      });
  }
  expect(connect).not.toHaveBeenCalled();
});

test('DB Manual verification checks the stored session when the token omits client_id', async () => {
  const owner = await verificationOwner();
  const oauthSession = syntheticToken({ sub: owner.subject });
  const noSession = syntheticToken({ sub: owner.subject, session_id: null });
  const sessionResponse = vi.fn((token: string) =>
    token === oauthSession
      ? new Response(null, { status: 403 })
      : Response.json([]),
  );
  syntheticSupabase(
    new Map([
      [owner.token, owner.subject],
      [oauthSession, owner.subject],
      [noSession, owner.subject],
    ]),
    { sessionResponse },
  );
  const factId = await importManualNight(
    manualNight(owner.personId, '2026-01-01', 8),
  );
  const preview = await verificationService.getRevision(owner.token, factId);
  const connect = vi.spyOn(verifier, 'connect');
  await expect(
    verificationService.getRevision(oauthSession, factId),
  ).rejects.toMatchObject({ code: 'authentication_required' });
  for (const decide of [
    verificationService.confirm,
    verificationService.revoke,
  ]) {
    await expect(decide(oauthSession, preview)).rejects.toMatchObject({
      code: 'authentication_required',
    });
    await expect(decide(noSession, preview)).rejects.toMatchObject({
      code: 'authentication_required',
    });
  }
  expect(sessionResponse.mock.calls).toEqual([
    [owner.token],
    [oauthSession],
    [oauthSession],
    [oauthSession],
  ]);
  expect(connect).not.toHaveBeenCalled();
});

test('DB Manual verification fails closed without a supported Supabase session verdict', async () => {
  const owner = await verificationOwner();
  const subjects = new Map([[owner.token, owner.subject]]);
  syntheticSupabase(subjects);
  const factId = await importManualNight(
    manualNight(owner.personId, '2026-01-01', 8),
  );
  const preview = await verificationService.getRevision(owner.token, factId);
  const connect = vi.spyOn(verifier, 'connect');

  const oldServerVerdict = vi.fn(() => Response.json([]));
  syntheticSupabase(subjects, {
    authVersion: 'v2.197.9',
    sessionResponse: oldServerVerdict,
  });
  await expect(
    verificationService.confirm(owner.token, preview),
  ).rejects.toMatchObject({ code: 'authentication_unavailable' });
  expect(oldServerVerdict).not.toHaveBeenCalled();
  syntheticSupabase(subjects, {
    sessionResponse: () =>
      Response.json({ code: 'not_found' }, { status: 404 }),
  });
  await expect(
    verificationService.confirm(owner.token, preview),
  ).rejects.toMatchObject({ code: 'authentication_unavailable' });
  expect(connect).not.toHaveBeenCalled();
});

test.each(['legacy', 'exact'])(
  'DB %s Manual revoke closes an unverified revision before a pending confirm arrives',
  async (mode) => {
    const owner = await verificationOwner();
    const delayedToken = syntheticToken({ sub: owner.subject }, 'delayed');
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    syntheticSupabase(
      new Map([
        [owner.token, owner.subject],
        [delayedToken, owner.subject],
      ]),
      {
        beforeProfile: async (token) => {
          if (token === delayedToken) {
            entered.resolve();
            await resume.promise;
          }
        },
      },
    );
    const factId =
      mode === 'exact'
        ? await writeExact(exactNight(owner.personId, 1, '8.0'))
        : await importManualNight(manualNight(owner.personId, '2026-01-01', 8));
    const preview = await verificationService.getRevision(owner.token, factId);
    expect(preview.verification).toBe('unverified');
    const pending = Promise.allSettled([
      verificationService.confirm(delayedToken, preview),
    ]);
    await entered.promise;
    try {
      await expect(
        verificationService.revoke(owner.token, preview),
      ).resolves.toEqual({ verification: 'unverified' });
    } finally {
      resume.resolve();
    }
    expect(await pending).toMatchObject([
      { status: 'rejected', reason: { code: 'stale_revision' } },
    ]);
    await expect(
      verificationService.revoke(owner.token, preview),
    ).resolves.toEqual({ verification: 'unverified' });
    const current = await verificationService.getRevision(owner.token, factId);
    expect(current.verification).toBe('unverified');
    expect(current.revision).not.toBe(preview.revision);
    expect(
      (
        await admin.query(
          `SELECT action, revision_fingerprint FROM health.sleep_verification_event
     WHERE person_id=$1 AND fact_id=$2`,
          [owner.personId, factId],
        )
      ).rows,
    ).toEqual([{ action: 'revoke', revision_fingerprint: preview.revision }]);
  },
);

test.each(['legacy', 'exact'])(
  'DB %s Manual verification rolls back audit and status when the status update fails',
  async (mode) => {
    const owner = await verificationOwner();
    syntheticSupabase(new Map([[owner.token, owner.subject]]));
    const factId =
      mode === 'exact'
        ? await writeExact(exactNight(owner.personId, 1, '8.0'))
        : await importManualNight(manualNight(owner.personId, '2026-01-01', 8));
    const preview = await verificationService.getRevision(owner.token, factId);
    await admin.query(
      `ALTER TABLE health.fact ADD CONSTRAINT test_verification_update_failure
     CHECK (id <> '${factId}'::uuid OR verification_revision = 0) NOT VALID`,
    );
    try {
      await expect(
        verificationService.confirm(owner.token, preview),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'test_verification_update_failure',
      });
      expect(
        (
          await admin.query(
            'SELECT 1 FROM health.sleep_verification_event WHERE person_id=$1 AND fact_id=$2',
            [owner.personId, factId],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        await verificationService.getRevision(owner.token, factId),
      ).toEqual(preview);
    } finally {
      await admin.query(
        'ALTER TABLE health.fact DROP CONSTRAINT test_verification_update_failure',
      );
    }
    await expect(
      verificationService.confirm(owner.token, preview),
    ).resolves.toEqual({ verification: 'user_verified' });
  },
);

test('DB Manual verification invalidates a stale preview when Raw support changes or returns', async () => {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const record = manualNight(owner.personId, '2026-01-01', 8);
  const factId = await importManualNight(record);
  const preview = await verificationService.getRevision(owner.token, factId);
  const extra = { ...record, externalRecordId: 'other-manual-record' };
  const [added, confirmation] = await Promise.allSettled([
    ingest(writer, extra),
    verificationService.confirm(owner.token, preview),
  ]);
  expect(added).toMatchObject({
    status: 'fulfilled',
    value: { state: 'duplicate' },
  });
  if (confirmation.status === 'rejected')
    expect(confirmation.reason).toMatchObject({ code: 'stale_revision' });
  const withExtra = await verificationService.getRevision(owner.token, factId);
  expect(withExtra.verification).toBe('unverified');
  expect(withExtra.supports).toHaveLength(2);
  await verificationService.confirm(owner.token, withExtra);
  await ingest(writer, {
    ...extra,
    version: 2,
    operation: 'delete',
    payload: {},
  });
  const remaining = await verificationService.getRevision(owner.token, factId);
  expect(remaining).toMatchObject({
    supports: preview.supports,
    verification: 'unverified',
  });
  await expect(
    verificationService.confirm(owner.token, preview),
  ).rejects.toMatchObject({ code: 'stale_revision' });
  await expect(
    verificationService.confirm(owner.token, withExtra),
  ).rejects.toMatchObject({ code: 'stale_revision' });
  await expect(
    verificationService.confirm(owner.token, remaining),
  ).resolves.toEqual({ verification: 'user_verified' });

  const external = await importManualNight({
    ...manualNight(owner.personId, '2026-01-02', 8),
    connectorId: 'synthetic-external',
  });
  await expect(
    verificationService.getRevision(owner.token, external),
  ).rejects.toMatchObject({ code: 'revision_unavailable' });
});

test('DB Manual verification moves a complete sleep series to sufficient and corrections preserve held', async () => {
  const owner = await verificationOwner();
  syntheticSupabase(new Map([[owner.token, owner.subject]]));
  const request = {
    startDate: '2026-01-29',
    endDateExclusive: '2026-02-05',
    asOfDate: '2026-02-05',
  };
  const factIds = [];
  for (let day = 1; day <= 35; day++) {
    const date = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
    factIds.push(
      await importManualNight(
        manualNight(owner.personId, date, day >= 29 && day <= 32 ? 7 : 8),
      ),
    );
  }
  expect(
    await sleepMeaningfulness(reader, owner.personId, request),
  ).toMatchObject({
    status: 'held',
    diff: {
      status: 'numeric_changed',
      deltaHours: -1,
      qualityStatus: 'limited',
    },
    persistence: {
      status: 'unavailable',
      reasonCode: 'persistence_quality_blocked',
    },
  });
  for (const factId of factIds) {
    const revision = await verificationService.getRevision(owner.token, factId);
    await verificationService.confirm(owner.token, revision);
  }
  const connect = vi.spyOn(reader, 'connect');
  const verified = await sleepMeaningfulness(reader, owner.personId, request);
  expect(connect).toHaveBeenCalledTimes(1);
  connect.mockRestore();
  expect(verified).toMatchObject({
    status: 'held',
    knowledgeAsOf: 'unavailable',
    diff: {
      status: 'numeric_changed',
      deltaHours: -1,
      qualityStatus: 'sufficient',
      calculatedAt: verified.calculatedAt,
    },
    magnitude: {
      status: 'unavailable',
      reasonCode: 'missing_precision_evidence',
      deltaSeconds: null,
    },
    baselineEvidence: {
      result: { status: 'sufficient', calculatedAt: verified.calculatedAt },
    },
    persistence: {
      status: 'pattern_observed',
      calculatedAt: verified.calculatedAt,
    },
  });
  const verifiedQuality = verified.baselineEvidence.result.quality.combined;
  expect(verifiedQuality.provenance.factIds).toEqual([...factIds].sort());
  expect(
    verifiedQuality.provenance.factSupports.every(
      ({ supports }) =>
        supports.length === 1 &&
        supports[0]?.connectorId === 'manual' &&
        !!supports[0].sourceId,
    ),
  ).toBe(true);

  const old = await verificationService.getRevision(owner.token, factIds[29]!);
  const corrected = await importManualNight(
    manualNight(owner.personId, '2026-01-30', 8, 2),
  );
  await expect(
    verificationService.confirm(owner.token, old),
  ).rejects.toMatchObject({ code: 'revision_unavailable' });
  const newRevision = await verificationService.getRevision(
    owner.token,
    corrected,
  );
  expect(newRevision.verification).toBe('unverified');
  await expect(
    verificationService.confirm(owner.token, {
      factId: corrected,
      revision: old.revision,
    }),
  ).rejects.toMatchObject({ code: 'stale_revision' });
  await verificationService.confirm(owner.token, newRevision);
  expect(
    await sleepMeaningfulness(reader, owner.personId, request),
  ).toMatchObject({
    status: 'held',
    diff: { status: 'unchanged', deltaHours: 0, qualityStatus: 'sufficient' },
    persistence: { status: 'pattern_not_observed' },
  });
  const current = await verificationService.getRevision(owner.token, corrected);
  await verificationService.revoke(owner.token, current);
  expect(
    await sleepMeaningfulness(reader, owner.personId, request),
  ).toMatchObject({
    status: 'held',
    diff: { status: 'unchanged', deltaHours: 0, qualityStatus: 'limited' },
    persistence: {
      status: 'unavailable',
      reasonCode: 'persistence_quality_blocked',
    },
  });
}, 60_000);

test('DB adjacent weeks compare person-scoped medians and preserve Raw lineage', async () => {
  const period: QualityWindow = {
    startDate: '2026-01-08',
    endDateExclusive: '2026-01-15',
    asOfDate: '2026-01-15',
    calculatedAt: '2026-01-15T00:00:00Z',
  };
  const a = await sleepPeriodComparison(reader, personA, period);
  const b = await sleepPeriodComparison(reader, personB, period);
  const partialA = await sleepMetricStatePair(reader, personA, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  const partialB = await sleepMetricStatePair(reader, personB, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  expect(partialA.diff.status).toBe('numeric_changed');
  expect(partialA.diff.qualityStatus).toBe('limited');
  expect(partialB.diff.status).toBe('unknown');
  expect(partialA.previous.identity.personId).toBe(personA);
  expect(partialB.previous.identity.personId).toBe(personB);
  expect(partialA.diff.quality?.combined.provenance.factIds).not.toEqual(
    partialB.diff.quality?.combined.provenance.factIds,
  );
  expect(partialA.previous.calculatedAt).toBe(partialA.current.calculatedAt);
  expect(partialA.current.calculatedAt).toBe(partialA.diff.calculatedAt);
  expect(partialA.diff.calculatedAt).toBe(
    partialA.diff.quality?.combined.calculatedAt,
  );
  expect(partialA.knowledgeAsOf).toBe('unavailable');
  expect(a.status).toBe('limited');
  expect(a.comparison).not.toBeNull();
  expect(a.quality.previous.coverage.observedDays).toBe(7);
  expect(a.quality.current.coverage.observedDays).toBe(7);
  expect(a.quality.combined.provenance.factSupports).toHaveLength(14);
  expect(a.quality.combined.duplicateReceiptCount).toBe('unavailable');
  expect(b.status).toBe('insufficient');
  expect(b.comparison).toBeNull();
  expect(b.quality.combined.provenance.factIds).toHaveLength(1);
  expect(
    b.quality.combined.provenance.factIds.some((id) =>
      a.quality.combined.provenance.factIds.includes(id),
    ),
  ).toBe(false);
  expect(await sleepPeriodComparison(reader, personA, period)).toEqual(a);
  const record = goldenRecords(personA).find(
    (item) =>
      item.payload.conceptId === 'sleep_duration' &&
      (item.payload.effective as { value: string }).value === '2026-01-08',
  )!;
  expect((await ingest(writer, record)).state).toBe('duplicate');
  expect(await sleepPeriodComparison(reader, personA, period)).toEqual(a);
});

test('DB missing week and connector boundary do not fabricate comparison', async () => {
  const missing = await sleepPeriodComparison(reader, personA, {
    startDate: '2026-02-22',
    endDateExclusive: '2026-03-01',
    asOfDate: '2026-03-01',
    calculatedAt: '2026-03-01T00:00:00Z',
  });
  expect(missing.status).toBe('insufficient');
  expect(missing.comparison).toBeNull();
  expect(missing.quality.previous.missingDates).toHaveLength(7);
  const switched = await sleepPeriodComparison(reader, personA, {
    startDate: '2026-03-02',
    endDateExclusive: '2026-03-09',
    asOfDate: '2026-03-09',
    calculatedAt: '2026-03-09T00:00:00Z',
  });
  expect(switched.quality.previous.coverage.observedDays).toBe(7);
  expect(switched.quality.current.coverage.observedDays).toBe(7);
  expect(switched.reasons).toContain('source_continuity_unproven');
  expect(switched.comparison).toBeNull();
  await expect(
    sleepPeriodComparison(reader, personA, {
      startDate: '2026-02-30',
      endDateExclusive: '2026-03-09',
      asOfDate: '2026-03-09',
      calculatedAt: '2026-03-09T00:00:00Z',
    }),
  ).rejects.toThrow();
});

test('DB correction, support swap and tombstones recompute period provenance and availability', async () => {
  const period: QualityWindow = {
    startDate: '2026-01-08',
    endDateExclusive: '2026-01-15',
    asOfDate: '2026-01-15',
    calculatedAt: '2026-01-15T00:00:00Z',
  };
  const original = goldenRecords(personD).find(
    (item) =>
      item.payload.conceptId === 'sleep_duration' &&
      (item.payload.effective as { value: string }).value === '2026-01-01',
  )!;
  const base = {
    ...original,
    eventKey: 'step11:2026-01-01',
    payload: {
      ...original.payload,
      value: { kind: 'quantity' as const, originalValue: 8, originalUnit: 'h' },
    },
  };
  const before = await sleepPeriodComparison(reader, personD, period);
  const initialState = await sleepMetricStatePair(reader, personD, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  expect(before.comparison?.absoluteDeltaHours).toBe(0);
  expect(initialState.diff.status).toBe('unchanged');
  const support = { ...base, externalRecordId: 'step11-second-support' };
  expect((await ingest(writer, support)).state).toBe('duplicate');
  const withSupport = await sleepPeriodComparison(reader, personD, period);
  expect(withSupport.comparison).toEqual(before.comparison);
  expect(withSupport.quality.combined.provenance.rawRecordIds).toHaveLength(15);
  expect(
    (
      await ingest(writer, {
        ...base,
        version: 2,
        operation: 'delete',
        payload: {},
      })
    ).state,
  ).toBe('imported');
  const afterSwap = await sleepPeriodComparison(reader, personD, period);
  const swappedState = await sleepMetricStatePair(reader, personD, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  expect(afterSwap.comparison).toEqual(before.comparison);
  expect(swappedState.diff.status).toBe('unchanged');
  expect(swappedState.previous.identity.factSupports).not.toEqual(
    initialState.previous.identity.factSupports,
  );
  expect(afterSwap.quality.combined.provenance.rawRecordIds).toHaveLength(14);
  expect(afterSwap.quality.combined.provenance.rawRecordIds).not.toEqual(
    before.quality.combined.provenance.rawRecordIds,
  );
  const firstCurrent = goldenRecords(personD).find(
    (item) =>
      item.payload.conceptId === 'sleep_duration' &&
      (item.payload.effective as { value: string }).value === '2026-01-08',
  )!;
  expect(
    (
      await ingest(writer, {
        ...firstCurrent,
        eventKey: 'step11:2026-01-08',
        version: 2,
        payload: {
          ...firstCurrent.payload,
          value: { kind: 'quantity', originalValue: 9, originalUnit: 'h' },
        },
      })
    ).state,
  ).toBe('imported');
  const singleCorrection = await sleepMetricStatePair(reader, personD, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  expect(singleCorrection.diff.status).toBe('unchanged');
  expect(singleCorrection.current.identity.inputFactIds).not.toEqual(
    swappedState.current.identity.inputFactIds,
  );
  for (const current of goldenRecords(personD).filter((item) => {
    const date = (item.payload.effective as { value: string }).value;
    return (
      item.payload.conceptId === 'sleep_duration' &&
      date >= '2026-01-09' &&
      date <= '2026-01-11'
    );
  })) {
    const date = (current.payload.effective as { value: string }).value;
    expect(
      (
        await ingest(writer, {
          ...current,
          eventKey: `step11:${date}`,
          version: 2,
          payload: {
            ...current.payload,
            value: { kind: 'quantity', originalValue: 9, originalUnit: 'h' },
          },
        })
      ).state,
    ).toBe('imported');
  }
  const corrected = await sleepPeriodComparison(reader, personD, period);
  const correctedState = await sleepMetricStatePair(reader, personD, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  expect(correctedState.diff).toMatchObject({
    status: 'numeric_changed',
    deltaHours: 1,
  });
  expect(corrected.comparison).toMatchObject({
    previousMedianHours: 8,
    currentMedianHours: 9,
    absoluteDeltaHours: 1,
    direction: 'increasing',
  });
  expect(corrected.quality.combined.provenance.rawRecordIds).not.toEqual(
    afterSwap.quality.combined.provenance.rawRecordIds,
  );
  expect(
    (
      await ingest(writer, {
        ...support,
        version: 2,
        operation: 'delete',
        payload: {},
      })
    ).state,
  ).toBe('imported');
  const removed = await sleepPeriodComparison(reader, personD, period);
  const removedState = await sleepMetricStatePair(reader, personD, {
    startDate: period.startDate,
    endDateExclusive: period.endDateExclusive,
    asOfDate: period.asOfDate,
  });
  expect(removed.status).toBe('insufficient');
  expect(removedState.diff.status).toBe('unknown');
  expect(removedState.diff.deltaHours).toBeNull();
  expect(removed.comparison).toBeNull();
  expect(removed.quality.previous.missingDates).toContain('2026-01-01');
});

test('person-scoped reader traces current facts to active Raw sources', async () => {
  const facts = await readCurrentSleepFacts(
    reader,
    personA,
    window.startDate,
    window.endDateExclusive,
  );
  expect(facts).toHaveLength(83);
  expect(facts.every((fact) => fact.supports.length === 1)).toBe(true);
  expect(new Set(facts.map((fact) => fact.supports[0]?.connectorId))).toEqual(
    new Set(['synthetic-device-a', 'synthetic-device-b']),
  );
  const quality = await sleepQuality(reader, personA, window);
  expect(quality.coverage.observedDays).toBe(83);
  expect(quality.missingDates).toHaveLength(7);
  expect(quality.sourceContinuity.status).toBe('transition');
  expect(quality.provenance.rawRecordIds).toHaveLength(83);
  expect(quality.provenance.supports).toHaveLength(83);
  expect(quality.provenance.factSupports).toHaveLength(83);
  expect(
    quality.provenance.factSupports.find(
      ({ factId }) => factId === facts[0]?.id,
    )?.supports,
  ).toEqual(facts[0]?.supports);
  expect(quality.provenance.supports[0]).toMatchObject({
    version: 1,
    transformation: 'm1-map-v1',
  });
  expect(quality.duplicateReceiptCount).toBe('unavailable');
  expect(await sleepQuality(reader, personA, window)).toEqual(quality);
});

test('exact retry cannot inflate canonical samples or provenance', async () => {
  const record = goldenRecords(personA).find(
    (item) => item.payload.conceptId === 'sleep_duration',
  )!;
  const before = await sleepQuality(reader, personA, window);
  expect((await ingest(writer, record)).state).toBe('duplicate');
  expect(await sleepQuality(reader, personA, window)).toEqual(before);
});

test('analytics role isolates persons and has no Raw or Canonical write privilege', async () => {
  const a = await sleepQuality(reader, personA, window);
  const b = await sleepQuality(reader, personB, window);
  expect(a.sampleCount).toBe(83);
  expect(b.sampleCount).toBe(1);
  expect(
    b.provenance.factIds.some((id) => a.provenance.factIds.includes(id)),
  ).toBe(false);

  const db = await reader.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE phisys_analytics');
    await db.query("SELECT set_config('app.person_id', $1, true)", [personA]);
    expect(
      (
        await db.query('SELECT id FROM health.fact WHERE person_id=$1', [
          personB,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      db.query(
        "UPDATE health.fact SET state='invalidated' WHERE person_id=$1",
        [personA],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
  const raw = await reader.connect();
  try {
    await raw.query('BEGIN');
    await raw.query('SET LOCAL ROLE phisys_analytics');
    await raw.query("SELECT set_config('app.person_id', $1, true)", [personA]);
    await expect(
      raw.query('SELECT payload FROM source.raw_record WHERE person_id=$1', [
        personA,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
    await raw.query('ROLLBACK');
    await raw.query('BEGIN');
    await raw.query('SET LOCAL ROLE phisys_analytics');
    await raw.query("SELECT set_config('app.person_id', $1, true)", [personA]);
    await expect(
      raw.query('DELETE FROM source.raw_record WHERE person_id=$1', [personA]),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await raw.query('ROLLBACK');
    raw.release();
  }
});

test('DB baseline resists a current shift and reference outlier', async () => {
  const result = await sleepBaselineTrend(reader, personC, {
    startDate: '2026-01-29',
    endDateExclusive: '2026-02-05',
    asOfDate: '2026-02-05',
    calculatedAt: '2026-02-05T00:00:00Z',
  });
  expect(result.status).toBe('limited');
  expect(result.baseline).toMatchObject({
    sampleDays: 28,
    medianHours: 8,
    madHours: 0.5,
    iqrHours: 1,
  });
  expect(result.trend).toMatchObject({
    currentMedianHours: 5,
    absoluteDeltaHours: -3,
    direction: 'decreasing',
  });
  expect(await sleepBaselineTrend(reader, personC, result.window)).toEqual(
    result,
  );
});

test('DB sleep Meaningfulness holds a descriptive change with scoped lineage', async () => {
  const request = {
    startDate: '2026-01-29',
    endDateExclusive: '2026-02-05',
    asOfDate: '2026-02-05',
  };
  const decision = await sleepMeaningfulness(reader, personC, request);
  const sparse = await sleepMeaningfulness(reader, personB, request);
  expect(decision).toMatchObject({
    status: 'held',
    reasonCodes: ['diff_limited_quality', 'baseline_limited_quality'],
    diff: {
      status: 'numeric_changed',
      deltaHours: -3.5,
      qualityStatus: 'limited',
      current: { personId: personC },
    },
    baselineEvidence: { result: { baseline: { sampleDays: 28 } } },
    persistence: {
      personId: personC,
      status: 'unavailable',
      reasonCode: 'persistence_quality_blocked',
    },
    knowledgeAsOf: 'unavailable',
  });
  expect(sparse).toMatchObject({
    reasonCodes: ['diff_insufficient_quality'],
    diff: { deltaHours: null, current: { personId: personB } },
    baselineEvidence: { result: { baseline: null } },
    persistence: {
      personId: personB,
      status: 'unavailable',
      reasonCode: 'persistence_current_coverage_insufficient',
    },
  });
  const quality = decision.baselineEvidence.result.quality;
  expect(quality.combined.calculatedAt).toBe(decision.diff.calculatedAt);
  expect(decision.persistence.calculatedAt).toBe(decision.diff.calculatedAt);
  expect(decision.persistence.inputFingerprint).toBe(
    decision.baselineEvidence.inputFingerprint,
  );
  const personRows = await readCurrentSleepFacts(
    reader,
    personC,
    '2026-01-01',
    request.endDateExclusive,
  );
  expect(quality.combined.provenance.factIds).toEqual(
    personRows.map(({ id }) => id).sort(),
  );
  expect(quality.combined.provenance.factSupports).toEqual(
    personRows
      .map(({ id, supports }) => ({ factId: id, supports }))
      .sort((a, b) => a.factId.localeCompare(b.factId)),
  );
  expect(quality.combined.provenance.rawRecordIds).toHaveLength(35);
  expect(
    sparse.baselineEvidence.result.quality.combined.provenance.factIds.some(
      (id) => quality.combined.provenance.factIds.includes(id),
    ),
  ).toBe(false);
});

test('DB sparse series and M1 source switch suppress baseline/trend', async () => {
  const sparseWindow: QualityWindow = {
    startDate: '2026-02-15',
    endDateExclusive: '2026-02-22',
    asOfDate: '2026-02-22',
    calculatedAt: '2026-02-22T00:00:00Z',
  };
  const missing = await sleepBaselineTrend(reader, personA, sparseWindow);
  expect(missing.status).toBe('insufficient');
  expect(missing.reasons).toContain('insufficient_current');
  expect(missing.baseline).toBeNull();
  expect(missing.trend).toBeNull();

  const sparse = await sleepBaselineTrend(reader, personB, {
    ...sparseWindow,
    startDate: '2026-01-29',
    endDateExclusive: '2026-02-05',
    asOfDate: '2026-02-05',
  });
  expect(sparse.reasons).toContain('insufficient_reference');
  expect(sparse.trend).toBeNull();

  const switched = await sleepBaselineTrend(reader, personA, {
    ...sparseWindow,
    startDate: '2026-03-09',
    endDateExclusive: '2026-03-16',
    asOfDate: '2026-03-16',
  });
  expect(switched.reasons).toContain('source_continuity_unproven');
  expect(switched.trend).toBeNull();
});

test('M1 accepts finite outlier but Quality excludes it from person-scoped samples', async () => {
  const record = goldenRecords(personB).find(
    (item) => item.payload.conceptId === 'sleep_duration',
  )!;
  expect(
    (
      await ingest(writer, {
        ...record,
        externalRecordId: 'person-b-impossible-sleep',
        payload: {
          ...record.payload,
          effective: { kind: 'local_date', value: '2026-01-02' },
          value: { kind: 'quantity', originalValue: 1000, originalUnit: 'h' },
        },
      })
    ).state,
  ).toBe('imported');
  const quality = await sleepQuality(reader, personB, window);
  expect(quality.sampleCount).toBe(1);
  expect(quality.coverage.observedDays).toBe(1);
  expect(quality.excludedFactIds).toHaveLength(1);
  expect(quality.reasons).toContain('invalid_point');
});
