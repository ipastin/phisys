import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  uuidv7,
  withPerson,
  type Pool,
  type PoolClient,
} from '@myphisys/database';
import {
  captureManualSleep,
  compareExact,
  decodeSleepCapture,
  DomainError,
  exactSleepSeconds,
  validateCanonical,
  validateSleepCaptureProfile,
  validateTemporal,
  type CanonicalInput,
  type FactKind,
  type FactValue,
  type Quantity,
  type SleepCaptureProfile,
  type SleepOriginal,
  type SleepSupportCapture,
  type TemporalValue,
} from '@myphisys/health-core';

export type { SleepCaptureProfile, SleepOriginal };

type ManualSleepEnvelope = {
  mode: SleepCaptureProfile['mode'];
  original: SleepOriginal;
};

export type SourceRecord = {
  personId: string;
  connectorId: string;
  externalRecordId: string;
  version: number;
  operation: 'upsert' | 'delete';
  recordedAt: string;
  eventKey?: string;
  payload: {
    conceptId?: string;
    kind?: FactKind;
    value?: FactValue;
    effective?: TemporalValue;
    manualSleepCapture?: ManualSleepEnvelope & {
      profile?: SleepCaptureProfile;
    };
  };
};

export type IngestionResult =
  | { state: 'imported'; rawId: string; factId?: string }
  | { state: 'duplicate'; rawId: string }
  | {
      state: 'needs_review';
      rawId: string;
      reason: 'version_collision' | 'value_conflict' | 'semantic_conflict';
    }
  | { state: 'quarantined'; rawId: string; reason: QuarantineReason };

export type QuarantineReason =
  | DomainError['code']
  | 'stale_version'
  | 'event_key_changed'
  | 'invalid_operation'
  | 'malformed_payload';

type Row = Record<string, unknown>;

const manualSleepInputFields = new Set([
  'captureMode',
  'precisionDigest',
  'ticksText',
  'valueText',
]);

function hasReservedSleepFields(value: unknown, manualSleep: boolean): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).some(
      (key) =>
        key === 'manualSleepCapture' ||
        key === 'manualSleepCaptures' ||
        (manualSleep && manualSleepInputFields.has(key)),
    )
  );
}

function hash(record: SourceRecord, trustedCapture: boolean): string {
  return (
    createHash('sha256')
      // Keep replay of serialized Raw distinct from a call through the trusted writer.
      .update(trustedCapture ? 'manual-sleep-capture-v1\0' : '')
      .update(
        JSON.stringify(record, (_, value: unknown) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort())
            : value,
        ),
      )
      .digest('hex')
  );
}

function defaultEventKey(record: SourceRecord): string {
  return JSON.stringify([record.connectorId, record.externalRecordId]);
}

function sameCanonicalValue(existing: unknown, incoming: FactValue): boolean {
  if (!existing || typeof existing !== 'object') return false;
  const value = existing as Record<string, unknown>;
  if (value.kind !== incoming.kind) return false;
  if (incoming.kind === 'status') return value.status === incoming.status;
  if (
    value.canonicalUnit !== incoming.canonicalUnit ||
    typeof value.canonicalValue !== 'number' ||
    typeof incoming.canonicalValue !== 'number'
  )
    return false;
  // Allow only floating-point conversion noise, not rounded measurements.
  return (
    Math.abs(value.canonicalValue - incoming.canonicalValue) <=
    Number.EPSILON *
      Math.max(
        1,
        Math.abs(value.canonicalValue),
        Math.abs(incoming.canonicalValue),
      )
  );
}

async function liveSupport(
  db: PoolClient,
  personId: string,
  factId: string,
  recordId: string,
  ignoreTombstoneId: string | null = null,
): Promise<{
  same: boolean;
  other: boolean;
  all: Set<string>;
  remaining: Set<string>;
  remainingConnectors: Set<string>;
}> {
  const support = await db.query<{
    id: string;
    same: boolean;
    connector_id: string;
  }>(
    `SELECT r.id, r.record_id=$3 AS same, s.connector_id
     FROM health.provenance p
     JOIN source.raw_record r ON r.id=p.raw_id AND r.person_id=p.person_id
     JOIN source.record sr ON sr.id=r.record_id AND sr.person_id=r.person_id
     JOIN source.source s ON s.id=sr.source_id AND s.person_id=sr.person_id
     WHERE p.person_id=$1 AND p.fact_id=$2
       AND r.operation='upsert'
       AND NOT EXISTS (
         SELECT 1 FROM source.raw_record tombstone
         LEFT JOIN source.quarantine q ON q.person_id=tombstone.person_id AND q.raw_id=tombstone.id
         WHERE tombstone.person_id=r.person_id AND tombstone.record_id=r.record_id
           AND tombstone.version>r.version AND tombstone.operation='delete' AND q.id IS NULL
           AND tombstone.id IS DISTINCT FROM $4::uuid
       )`,
    [personId, factId, recordId, ignoreTombstoneId],
  );
  const remaining = support.rows.filter((row) => !row.same);
  return {
    same: support.rows.some((row) => row.same),
    other: remaining.length > 0,
    all: new Set(support.rows.map((row) => row.id)),
    remaining: new Set(remaining.map((row) => row.id)),
    remainingConnectors: new Set(remaining.map((row) => row.connector_id)),
  };
}

async function markManualSleepSupportChanged(
  db: PoolClient,
  personId: string,
  factId: string,
  value: Quantity | null,
  nextEpistemic: 'user_reported' | 'source_recorded' | null = null,
) {
  await db.query(
    `UPDATE health.fact
     SET value=COALESCE($3::jsonb, value),
         epistemic=COALESCE($4, epistemic),
         verification_revision=verification_revision+1,
         verification=CASE WHEN verification='user_verified' OR $4='user_reported' OR epistemic<>$4
                           THEN 'unverified' ELSE verification END
     WHERE person_id=$1 AND id=$2 AND concept_id='sleep_duration'
       AND (epistemic='user_reported' OR (epistemic='source_recorded' AND $3::jsonb IS NOT NULL))`,
    [personId, factId, value ? JSON.stringify(value) : null, nextEpistemic],
  );
}

function sleepCaptures(value: unknown): SleepSupportCapture[] {
  const quantity = value as Partial<Quantity> | null;
  if (
    quantity?.kind !== 'quantity' ||
    !Array.isArray(quantity.manualSleepCaptures)
  )
    return [];
  return quantity.manualSleepCaptures.filter(
    (entry) =>
      typeof entry?.rawId === 'string' &&
      decodeSleepCapture(entry.capture) !== undefined,
  );
}

function coversLiveSupports(
  captures: SleepSupportCapture[],
  live: ReadonlySet<string>,
): boolean {
  const capturedIds = new Set(captures.map(({ rawId }) => rawId));
  return (
    live.size > 0 &&
    capturedIds.size === live.size &&
    [...live].every((id) => capturedIds.has(id))
  );
}

async function hasUnresolvedConflict(
  db: PoolClient,
  personId: string,
  factId: string,
) {
  const conflict = await db.query(
    "SELECT 1 FROM health.conflict WHERE person_id=$1 AND existing_fact_id=$2 AND state='unresolved' LIMIT 1",
    [personId, factId],
  );
  return conflict.rows.length > 0;
}

async function survivingExternalSleepHours(
  db: PoolClient,
  personId: string,
  live: ReadonlySet<string>,
  originRawId: string,
): Promise<number> {
  // Reproject from an accepted external upsert, preferring the original support while it is live.
  const source = await db.query<{ hours: unknown }>(
    `SELECT payload #> '{payload,value,originalValue}' AS hours FROM source.raw_record
     WHERE person_id=$1 AND id=ANY($2::uuid[]) AND payload #>> '{payload,value,originalUnit}'='h'
     ORDER BY (id=$3) DESC, id LIMIT 1`,
    [personId, [...live], originRawId],
  );
  const hours = source.rows[0]?.hours;
  if (typeof hours !== 'number' || !Number.isFinite(hours))
    throw new Error(
      'Accepted external sleep support is missing its original hours',
    );
  return hours;
}

function updateCaptures(
  value: unknown,
  captures: SleepSupportCapture[],
  projectCapturedHours = false,
): Quantity | null {
  const quantity = value as Quantity;
  if (!captures.length) {
    if (!quantity.manualSleepCaptures) return null;
    const result = { ...quantity };
    delete result.manualSleepCaptures;
    return result;
  }
  const updated = { ...quantity, manualSleepCaptures: captures };
  // Keep the existing Number until every live support can supply its replacement.
  if (projectCapturedHours) {
    const { capture } = captures[0]!;
    const seconds = exactSleepSeconds(capture);
    if (
      captures.every(
        (entry) =>
          compareExact(exactSleepSeconds(entry.capture), seconds) === 0,
      )
    ) {
      const { hours } = captureManualSleep(capture.profile, capture.original);
      updated.originalValue = hours;
      updated.canonicalValue = hours;
    }
  }
  return updated;
}

async function emit(
  db: PoolClient,
  personId: string,
  key: string,
  type: string,
  refId: string,
): Promise<void> {
  await db.query(
    'INSERT INTO jobs.outbox (id, person_id, event_key, type, ref_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (person_id, event_key) DO NOTHING',
    [uuidv7(), personId, key, type, refId],
  );
}

async function quarantine(
  db: PoolClient,
  personId: string,
  rawId: string,
  reason: QuarantineReason,
): Promise<IngestionResult> {
  await db.query(
    'INSERT INTO source.quarantine (id, person_id, raw_id, reason) VALUES ($1,$2,$3,$4)',
    [uuidv7(), personId, rawId, reason],
  );
  await emit(db, personId, `${rawId}:quarantine`, 'source.quarantined', rawId);
  return { state: 'quarantined', rawId, reason };
}

export function createManualSleepIngestor(
  pool: Pool,
  profile?: SleepCaptureProfile,
): (record: SourceRecord, original: SleepOriginal) => Promise<IngestionResult> {
  const configured =
    profile === undefined ? undefined : validateSleepCaptureProfile(profile);

  return async (record, original) => {
    const envelope = record.payload.manualSleepCapture;
    if (
      !configured ||
      !envelope ||
      envelope.mode !== configured.mode ||
      !isDeepStrictEqual(envelope.original, original) ||
      record.connectorId !== 'manual' ||
      record.operation !== 'upsert' ||
      record.payload.conceptId !== 'sleep_duration' ||
      record.payload.kind !== 'observation' ||
      record.payload.effective?.kind !== 'local_date'
    )
      throw new DomainError(
        'invalid_value',
        'A configured Manual sleep capture is required',
      );
    const field =
      configured.mode === 'decimal_hours' ? 'valueText' : 'ticksText';
    const text = original?.[field];
    if (
      typeof text !== 'string' ||
      Object.keys(original).length !== 1 ||
      text.length > configured.maxDigits + (field === 'valueText' ? 1 : 0) ||
      [
        text,
        record.externalRecordId,
        record.recordedAt,
        record.eventKey ?? '',
        record.payload.effective.value,
      ].some(
        (value) =>
          typeof value !== 'string' ||
          value.includes('\0') ||
          !value.isWellFormed(),
      )
    )
      throw new DomainError(
        'invalid_value',
        'Manual sleep input contains an invalid string',
      );
    const captured: SleepOriginal =
      field === 'valueText' ? { valueText: text } : { ticksText: text };
    const raw: SourceRecord = {
      personId: record.personId,
      connectorId: 'manual',
      externalRecordId: record.externalRecordId,
      version: record.version,
      operation: 'upsert',
      recordedAt: record.recordedAt,
      ...(record.eventKey !== undefined ? { eventKey: record.eventKey } : {}),
      payload: {
        conceptId: 'sleep_duration',
        kind: 'observation',
        effective: {
          kind: 'local_date',
          value: record.payload.effective.value,
        },
        manualSleepCapture: {
          mode: configured.mode,
          original: captured,
          profile: configured,
        },
      },
    };
    return ingestRecord(pool, raw, {
      profile: configured,
      original: captured,
    });
  };
}

export function ingest(
  pool: Pool,
  record: SourceRecord,
): Promise<IngestionResult> {
  return ingestRecord(pool, record);
}

async function ingestRecord(
  pool: Pool,
  record: SourceRecord,
  trustedCapture?: { profile: SleepCaptureProfile; original: SleepOriginal },
): Promise<IngestionResult> {
  if (
    !record.connectorId ||
    !record.externalRecordId ||
    !Number.isSafeInteger(record.version) ||
    record.version < 1 ||
    record.version > 2_147_483_647 ||
    (record.eventKey !== undefined &&
      (typeof record.eventKey !== 'string' || record.eventKey.length === 0))
  )
    throw new DomainError(
      'invalid_identity',
      'Connector, external record ID, nonempty event key and int32 version are required',
    );
  return withPerson(pool, record.personId, async (db) => {
    const sourceId = uuidv7();
    await db.query(
      'INSERT INTO source.source (id, person_id, connector_id) VALUES ($1,$2,$3) ON CONFLICT (person_id, connector_id) DO NOTHING',
      [sourceId, record.personId, record.connectorId],
    );
    const source = await db.query<Row>(
      'SELECT id FROM source.source WHERE person_id=$1 AND connector_id=$2',
      [record.personId, record.connectorId],
    );
    const actualSourceId = source.rows[0]?.id;
    if (typeof actualSourceId !== 'string')
      throw new Error('Source identity was not available');

    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${record.personId}:${record.connectorId}:${record.externalRecordId}`,
    ]);
    await db.query(
      'INSERT INTO source.record (id, person_id, source_id, external_record_id) VALUES ($1,$2,$3,$4) ON CONFLICT (person_id, source_id, external_record_id) DO NOTHING',
      [uuidv7(), record.personId, actualSourceId, record.externalRecordId],
    );
    const sourceRecord = await db.query<Row>(
      'SELECT id FROM source.record WHERE person_id=$1 AND source_id=$2 AND external_record_id=$3',
      [record.personId, actualSourceId, record.externalRecordId],
    );
    const recordId = sourceRecord.rows[0]?.id;
    if (typeof recordId !== 'string')
      throw new Error('Source record identity was not available');

    const prior = await db.query<Row>(
      "SELECT id, version, content_hash, payload->>'eventKey' AS prior_event_key FROM source.raw_record WHERE person_id=$1 AND record_id=$2 ORDER BY version DESC, ingested_at DESC",
      [record.personId, recordId],
    );
    const contentHash = hash(record, Boolean(trustedCapture));
    const exact = prior.rows.find(
      (row) =>
        row.version === record.version && row.content_hash === contentHash,
    );
    if (exact && typeof exact.id === 'string')
      return { state: 'duplicate', rawId: exact.id };

    const rawId = uuidv7();
    let validRecordedAt = true;
    try {
      validateTemporal({ kind: 'instant', value: record.recordedAt });
    } catch {
      validRecordedAt = false;
    }
    const operation =
      record.operation === 'upsert' || record.operation === 'delete'
        ? record.operation
        : 'unknown';
    await db.query(
      'INSERT INTO source.raw_record (id, person_id, record_id, version, operation, payload, content_hash, recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        rawId,
        record.personId,
        recordId,
        record.version,
        operation,
        JSON.stringify(record),
        contentHash,
        validRecordedAt ? record.recordedAt : null,
      ],
    );
    await emit(
      db,
      record.personId,
      `${rawId}:received`,
      'source.received',
      rawId,
    );

    if (prior.rows.some((row) => row.version === record.version)) {
      await db.query(
        'INSERT INTO source.quarantine (id, person_id, raw_id, reason) VALUES ($1,$2,$3,$4)',
        [uuidv7(), record.personId, rawId, 'version_collision'],
      );
      await emit(
        db,
        record.personId,
        `${rawId}:review`,
        'source.needs_review',
        rawId,
      );
      return { state: 'needs_review', rawId, reason: 'version_collision' };
    }
    if (prior.rows.length && Number(prior.rows[0]?.version) > record.version)
      return quarantine(db, record.personId, rawId, 'stale_version');
    if (operation === 'unknown')
      return quarantine(db, record.personId, rawId, 'invalid_operation');
    if (!validRecordedAt)
      return quarantine(db, record.personId, rawId, 'invalid_time');
    if (
      !trustedCapture &&
      [record, record.payload, record.payload?.value].some((value) =>
        hasReservedSleepFields(
          value,
          record.connectorId === 'manual' &&
            record.payload?.conceptId === 'sleep_duration',
        ),
      )
    )
      return quarantine(db, record.personId, rawId, 'malformed_payload');

    const eventKey = record.eventKey ?? defaultEventKey(record);
    const first = prior.rows.at(-1);
    if (
      first &&
      (first.prior_event_key ?? defaultEventKey(record)) !== eventKey
    )
      return quarantine(db, record.personId, rawId, 'event_key_changed');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${record.personId}:event:${eventKey}`,
    ]);
    const current = await db.query<Row & { origin_raw_id: string }>(
      'SELECT id, concept_id, kind, value, effective, origin_raw_id FROM health.fact WHERE person_id=$1 AND event_key=$2 AND state=$3 FOR UPDATE',
      [record.personId, eventKey, 'current'],
    );
    const fact = current.rows[0];

    if (record.operation === 'delete') {
      if (fact && typeof fact.id === 'string') {
        // Find the live support before this accepted tombstone.
        const support = await liveSupport(
          db,
          record.personId,
          fact.id,
          recordId,
          rawId,
        );
        if (!support.other) {
          await db.query(
            'UPDATE health.fact SET state=$1 WHERE person_id=$2 AND id=$3',
            ['invalidated', record.personId, fact.id],
          );
          await emit(
            db,
            record.personId,
            `${rawId}:invalidated`,
            'health.invalidated',
            fact.id,
          );
        } else if (support.same && fact.concept_id === 'sleep_duration') {
          const captures = sleepCaptures(fact.value).filter(({ rawId }) =>
            support.remaining.has(rawId),
          );
          const onlyExactManualRemains =
            support.remainingConnectors.size === 1 &&
            support.remainingConnectors.has('manual') &&
            coversLiveSupports(captures, support.remaining);
          let value = updateCaptures(
            fact.value,
            captures,
            onlyExactManualRemains,
          );
          const restoreExternal =
            record.connectorId === 'manual' &&
            !support.remainingConnectors.has('manual');
          if (restoreExternal) {
            const hours = await survivingExternalSleepHours(
              db,
              record.personId,
              support.remaining,
              fact.origin_raw_id,
            );
            value = {
              ...(value ?? (fact.value as Quantity)),
              originalValue: hours,
              canonicalValue: hours,
            };
          }
          await markManualSleepSupportChanged(
            db,
            record.personId,
            fact.id,
            value,
            onlyExactManualRemains
              ? 'user_reported'
              : restoreExternal
                ? 'source_recorded'
                : null,
          );
        }
      }
      return { state: 'imported', rawId };
    }

    let input: CanonicalInput;
    try {
      let value = structuredClone(record.payload.value) as FactValue;
      if (trustedCapture) {
        let result: ReturnType<typeof captureManualSleep>;
        try {
          result = captureManualSleep(
            trustedCapture.profile,
            trustedCapture.original,
          );
        } catch (error) {
          if (error instanceof TypeError || error instanceof RangeError)
            throw new DomainError('invalid_value', error.message);
          throw error;
        }
        const { capture, hours } = result;
        value = {
          kind: 'quantity',
          originalValue: hours,
          originalUnit: 'h',
          manualSleepCaptures: [{ rawId, capture }],
        };
      }
      input = validateCanonical({
        personId: record.personId,
        provenanceRawId: rawId,
        conceptId: record.payload.conceptId ?? '',
        kind: record.payload.kind ?? 'observation',
        value,
        effective: structuredClone(record.payload.effective) as TemporalValue,
        recordedAt: record.recordedAt,
        epistemic:
          record.connectorId === 'manual' ? 'user_reported' : 'source_recorded',
        verification: 'unverified',
      });
    } catch (error) {
      if (error instanceof DomainError || error instanceof TypeError)
        return quarantine(
          db,
          record.personId,
          rawId,
          error instanceof DomainError ? error.code : 'malformed_payload',
        );
      throw error;
    }

    if (fact && typeof fact.id === 'string') {
      const sleep =
        fact.concept_id === 'sleep_duration' &&
        input.conceptId === 'sleep_duration';
      let support = sleep
        ? await liveSupport(db, record.personId, fact.id, recordId)
        : undefined;
      const captures = sleepCaptures(fact.value).filter(({ rawId }) =>
        support?.all.has(rawId),
      );
      const incoming =
        input.value.kind === 'quantity'
          ? input.value.manualSleepCaptures?.[0]
          : undefined;
      const preciseAgreement =
        !incoming ||
        captures.every(
          ({ capture }) =>
            compareExact(
              exactSleepSeconds(capture),
              exactSleepSeconds(incoming.capture),
            ) === 0,
        );
      const sameCaptureProfile =
        !support?.same ||
        support.other ||
        (incoming
          ? coversLiveSupports(captures, support.all) &&
            captures.every(({ capture }) =>
              isDeepStrictEqual(capture.profile, incoming.capture.profile),
            )
          : captures.length === 0);
      const sameObservation =
        fact.concept_id === input.conceptId &&
        fact.kind === input.kind &&
        preciseAgreement &&
        sameCanonicalValue(fact.value, input.value) &&
        isDeepStrictEqual(fact.effective, input.effective);
      // Keep a disputed observation on its factId when only capture metadata changes.
      if (
        sameObservation &&
        (sameCaptureProfile ||
          (await hasUnresolvedConflict(db, record.personId, fact.id)))
      ) {
        await db.query(
          'INSERT INTO health.provenance (person_id, fact_id, raw_id, transformation) VALUES ($1,$2,$3,$4)',
          [record.personId, fact.id, rawId, 'm1-map-v1'],
        );
        if (sleep) {
          if (incoming) captures.push(incoming);
          await markManualSleepSupportChanged(
            db,
            record.personId,
            fact.id,
            updateCaptures(fact.value, captures),
          );
        }
        await emit(
          db,
          record.personId,
          `${rawId}:support`,
          'health.support_added',
          fact.id,
        );
        return { state: 'duplicate', rawId };
      }
      support ??= await liveSupport(db, record.personId, fact.id, recordId);
      if (
        !support.same ||
        support.other ||
        fact.concept_id !== input.conceptId ||
        fact.kind !== input.kind
      ) {
        const reason =
          fact.concept_id !== input.conceptId || fact.kind !== input.kind
            ? 'semantic_conflict'
            : 'value_conflict';
        await db.query(
          'INSERT INTO health.conflict (id, person_id, event_key, existing_fact_id, incoming_raw_id, type) VALUES ($1,$2,$3,$4,$5,$6)',
          [uuidv7(), record.personId, eventKey, fact.id, rawId, reason],
        );
        await emit(
          db,
          record.personId,
          `${rawId}:conflict`,
          'health.conflict',
          fact.id,
        );
        return { state: 'needs_review', rawId, reason };
      }
      await db.query(
        'UPDATE health.fact SET state=$1 WHERE person_id=$2 AND id=$3',
        ['superseded', record.personId, fact.id],
      );
    }

    const factId = uuidv7();
    await db.query(
      `INSERT INTO health.fact
      (id, person_id, concept_id, kind, value, effective, recorded_at, epistemic, verification, state, event_key, supersedes_id, origin_raw_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'current',$10,$11,$12)`,
      [
        factId,
        record.personId,
        input.conceptId,
        input.kind,
        JSON.stringify(input.value),
        JSON.stringify(input.effective),
        input.recordedAt,
        input.epistemic,
        input.verification,
        eventKey,
        fact?.id ?? null,
        rawId,
      ],
    );
    await db.query(
      'INSERT INTO health.provenance (person_id, fact_id, raw_id, transformation) VALUES ($1,$2,$3,$4)',
      [record.personId, factId, rawId, 'm1-map-v1'],
    );
    await db.query(
      'INSERT INTO health.event (person_id, fact_id, kind, effective) VALUES ($1,$2,$3,$4)',
      [record.personId, factId, input.kind, JSON.stringify(input.effective)],
    );
    await emit(
      db,
      record.personId,
      `${rawId}:fact`,
      'health.fact_imported',
      factId,
    );
    return { state: 'imported', rawId, factId };
  });
}
