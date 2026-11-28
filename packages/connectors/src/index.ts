import {
  createManualSleepIngestor,
  type SleepCaptureProfile,
  type SleepOriginal,
  type SourceRecord,
} from '@myphisys/ingestion';

type ManualBase = {
  personId: string;
  externalRecordId: string;
  version: number;
  recordedAt: string;
  effective: SourceRecord['payload']['effective'];
  eventKey?: string;
};

export type ManualSleepInput = ManualBase &
  SleepOriginal & {
    type: 'observation';
    conceptId: 'sleep_duration';
    unit: 'h';
    value?: never;
  };

export type ManualInput = ManualBase &
  (
    | { type: 'weight'; value: number; unit: 'kg' | 'lb' }
    | {
        type: 'blood_pressure';
        systolic: number;
        diastolic: number;
        unit: 'mm[Hg]';
      }
    | {
        type: 'observation';
        conceptId:
          | 'sleep_duration'
          | 'heart_rate'
          | 'steps'
          | 'glucose'
          | 'body_temperature';
        value: number;
        unit: string;
      }
    | { type: 'symptom'; status: 'present' | 'absent' | 'unknown' }
    | { type: 'delete'; recordType: 'single' | 'blood_pressure' }
  );

const sleepInputKeys = new Set([
  'type',
  'conceptId',
  'unit',
  'personId',
  'externalRecordId',
  'version',
  'recordedAt',
  'effective',
  'eventKey',
  'valueText',
  'ticksText',
]);

function isExactInput(
  input: ManualInput | ManualSleepInput,
): input is ManualSleepInput {
  return 'valueText' in input || 'ticksText' in input;
}

export function createManualSleepWriter(
  pool: Parameters<typeof createManualSleepIngestor>[0],
  profile?: SleepCaptureProfile,
) {
  const write = createManualSleepIngestor(pool, profile);
  return async (input: ManualSleepInput) => {
    const record = manualRecords(input)[0]!;
    const original = record.payload.manualSleepCapture?.original;
    if (!original)
      throw new Error('An exact Manual sleep original is required');
    return write(record, original);
  };
}

export function manualRecords(
  input: ManualInput | ManualSleepInput,
): SourceRecord[] {
  const base = {
    personId: input.personId,
    connectorId: 'manual',
    version: input.version,
    recordedAt: input.recordedAt,
    ...(input.eventKey ? { eventKey: input.eventKey } : {}),
  };
  if (isExactInput(input)) {
    const hasValue = 'valueText' in input;
    if (
      Object.keys(input).some((key) => !sleepInputKeys.has(key)) ||
      input.type !== 'observation' ||
      input.conceptId !== 'sleep_duration' ||
      input.unit !== 'h' ||
      input.effective?.kind !== 'local_date' ||
      hasValue === 'ticksText' in input ||
      typeof (hasValue ? input.valueText : input.ticksText) !== 'string'
    )
      throw new Error(
        'Exact Manual sleep requires one original and a local date',
      );
    return [
      {
        ...base,
        externalRecordId: input.externalRecordId,
        operation: 'upsert',
        payload: {
          conceptId: 'sleep_duration',
          kind: 'observation',
          effective: input.effective,
          manualSleepCapture: {
            mode: hasValue ? 'decimal_hours' : 'ticks',
            original: hasValue
              ? { valueText: input.valueText! }
              : { ticksText: input.ticksText! },
          },
        },
      },
    ];
  }
  if (input.type === 'delete') {
    if (input.recordType === 'blood_pressure')
      return ['systolic', 'diastolic'].map((component) => ({
        ...base,
        externalRecordId: `${input.externalRecordId}:${component}`,
        ...(input.eventKey
          ? { eventKey: `${input.eventKey}:${component}` }
          : {}),
        operation: 'delete' as const,
        payload: {},
      }));
    return [
      {
        ...base,
        externalRecordId: input.externalRecordId,
        operation: 'delete',
        payload: {},
      },
    ];
  }
  if (!input.effective) throw new Error('Effective time is required');
  if (input.type === 'blood_pressure') {
    return [
      {
        ...base,
        externalRecordId: `${input.externalRecordId}:systolic`,
        ...(input.eventKey ? { eventKey: `${input.eventKey}:systolic` } : {}),
        operation: 'upsert',
        payload: {
          conceptId: 'systolic_bp',
          kind: 'observation',
          value: {
            kind: 'quantity',
            originalValue: input.systolic,
            originalUnit: input.unit,
          },
          effective: input.effective,
        },
      },
      {
        ...base,
        externalRecordId: `${input.externalRecordId}:diastolic`,
        ...(input.eventKey ? { eventKey: `${input.eventKey}:diastolic` } : {}),
        operation: 'upsert',
        payload: {
          conceptId: 'diastolic_bp',
          kind: 'observation',
          value: {
            kind: 'quantity',
            originalValue: input.diastolic,
            originalUnit: input.unit,
          },
          effective: input.effective,
        },
      },
    ];
  }
  if (input.type === 'symptom')
    return [
      {
        ...base,
        externalRecordId: input.externalRecordId,
        operation: 'upsert',
        payload: {
          conceptId: 'symptom',
          kind: 'symptom',
          value: { kind: 'status', status: input.status },
          effective: input.effective,
        },
      },
    ];
  const conceptId = input.type === 'weight' ? 'weight' : input.conceptId;
  return [
    {
      ...base,
      externalRecordId: input.externalRecordId,
      operation: 'upsert',
      payload: {
        conceptId,
        kind: 'observation',
        value: {
          kind: 'quantity',
          originalValue: input.value,
          originalUnit: input.unit,
        },
        effective: input.effective,
      },
    },
  ];
}
