import { createHash } from 'node:crypto';
import {
  compareExact,
  decodeSleepCapture,
  exactSleepSeconds,
  type ExactFraction,
  type ManualSleepCapture,
  type SleepSupportCapture,
} from '@myphisys/health-core';
import type { SleepFactRow } from './analytics.js';

export const exactSleepVerificationPolicy =
  'manual-sleep-verification-exact-v1';

export type VerifiedSleepPrecision = {
  status: 'verified';
  personId: string;
  factId: string;
  localDate: string;
  fromRevision: string;
  revisionFingerprint: string;
  digest: string;
  policyVersion: string;
  seconds: ExactFraction;
  captures: SleepSupportCapture[];
};

type UnavailableSleepPrecision = {
  status: 'unavailable';
  reason:
    'missing_precision_evidence' | 'revision_unconfirmed' | 'support_mismatch';
};
export type SleepPrecision = VerifiedSleepPrecision | UnavailableSleepPrecision;
export type SleepSupport = SleepFactRow['supports'][number];
type ConfirmedSleepSupport = SleepSupport & { capture: ManualSleepCapture };

function unavailable(
  reason: UnavailableSleepPrecision['reason'],
): UnavailableSleepPrecision {
  return { status: 'unavailable', reason };
}

export function localSleepDate(effective: unknown): string | undefined {
  if (
    effective &&
    typeof effective === 'object' &&
    'kind' in effective &&
    effective.kind === 'local_date' &&
    'value' in effective &&
    typeof effective.value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(effective.value) &&
    new Date(effective.value).toJSON()?.slice(0, 10) === effective.value
  )
    return effective.value;
}

export function inspectSleepCaptures(
  value: unknown,
  liveSupports: SleepSupport[],
) {
  const missing = unavailable('missing_precision_evidence');
  const mismatch = unavailable('support_mismatch');
  if (!value || typeof value !== 'object' || !('manualSleepCaptures' in value))
    return { supports: liveSupports, evidence: missing };
  if (
    !('kind' in value) ||
    value.kind !== 'quantity' ||
    !('originalUnit' in value) ||
    value.originalUnit !== 'h' ||
    !('canonicalUnit' in value) ||
    value.canonicalUnit !== 'h' ||
    !('canonicalValue' in value) ||
    typeof value.canonicalValue !== 'number' ||
    !Number.isFinite(value.canonicalValue) ||
    !('originalValue' in value) ||
    value.originalValue !== value.canonicalValue ||
    !Array.isArray(value.manualSleepCaptures)
  )
    return { supports: liveSupports, evidence: mismatch };

  const ids = new Set(liveSupports.map(({ rawId }) => rawId));
  const captures = new Map<string, ManualSleepCapture>();
  for (const entry of value.manualSleepCaptures as unknown[]) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      Object.keys(entry).length !== 2 ||
      !('rawId' in entry) ||
      typeof entry.rawId !== 'string' ||
      !ids.has(entry.rawId) ||
      captures.has(entry.rawId) ||
      !('capture' in entry)
    )
      return { supports: liveSupports, evidence: mismatch };
    const capture = decodeSleepCapture(entry.capture);
    if (!capture) return { supports: liveSupports, evidence: mismatch };
    captures.set(entry.rawId, capture);
  }

  const supportedCaptures: ConfirmedSleepSupport[] = [];
  const supports = liveSupports.map((support) => {
    const capture = captures.get(support.rawId);
    if (!capture) return support;
    const captured = { ...support, capture };
    supportedCaptures.push(captured);
    return captured;
  });
  if (!supports.length || supportedCaptures.length !== supports.length)
    return { supports, evidence: missing };
  const seconds = exactSleepSeconds(supportedCaptures[0]!.capture);
  if (
    ids.size !== supports.length ||
    !decodeSleepCapture(supportedCaptures[0]!.capture, value.canonicalValue) ||
    supportedCaptures.some(
      ({ connectorId, capture }) =>
        connectorId !== 'manual' ||
        compareExact(exactSleepSeconds(capture), seconds) !== 0,
    )
  )
    return { supports, evidence: mismatch };
  return {
    supports,
    evidence: {
      status: 'ready' as const,
      seconds,
      supports: supportedCaptures,
    },
  };
}

type DigestBinding = Pick<
  VerifiedSleepPrecision,
  'personId' | 'factId' | 'localDate' | 'fromRevision' | 'revisionFingerprint'
>;

function captureIdentity({
  schemaVersion,
  profile,
  original,
  ticks,
}: ManualSleepCapture) {
  return [
    schemaVersion,
    profile.id,
    profile.version,
    profile.unit,
    profile.mode,
    profile.step.numerator,
    profile.step.denominator,
    profile.maxDigits,
    original.valueText ?? original.ticksText,
    ticks,
  ];
}

function byRawId(a: { rawId: string }, b: { rawId: string }): number {
  return a.rawId < b.rawId ? -1 : Number(a.rawId !== b.rawId);
}

export function sleepPrecisionDigest(
  binding: DigestBinding,
  supports: readonly ConfirmedSleepSupport[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        exactSleepVerificationPolicy,
        binding.personId,
        binding.factId,
        binding.localDate,
        binding.fromRevision,
        binding.revisionFingerprint,
        [...supports]
          .sort(byRawId)
          .map(
            ({
              rawId,
              sourceId,
              connectorId,
              version,
              transformation,
              capture,
            }) => [
              rawId,
              sourceId,
              connectorId,
              version,
              transformation,
              ...captureIdentity(capture),
            ],
          ),
      ]),
    )
    .digest('hex');
}

export type SleepPrecisionAudit = {
  fromRevision: string;
  revisionFingerprint: string;
  digest: string;
  policyVersion: string;
};

export function verifySleepPrecisionAudit(
  row: SleepFactRow,
  personId: string,
  audit: SleepPrecisionAudit | null | undefined,
): SleepPrecision {
  if (row.has_unresolved_conflict) return unavailable('support_mismatch');
  const { evidence } = inspectSleepCaptures(row.value, row.supports);
  if (evidence.status !== 'ready') return evidence;
  if (
    row.verification !== 'user_verified' ||
    row.epistemic !== 'user_reported' ||
    !audit
  )
    return unavailable('revision_unconfirmed');

  const localDate = localSleepDate(row.effective);
  if (
    !localDate ||
    audit.policyVersion !== exactSleepVerificationPolicy ||
    typeof audit.fromRevision !== 'string' ||
    !/^(0|[1-9]\d{0,18})$/.test(audit.fromRevision) ||
    String(BigInt(audit.fromRevision) + 1n) !== row.verification_revision ||
    typeof audit.revisionFingerprint !== 'string' ||
    !/^[\da-f]{64}$/.test(audit.revisionFingerprint)
  )
    return unavailable('support_mismatch');
  const binding = {
    personId,
    factId: row.id,
    localDate,
    fromRevision: audit.fromRevision,
    revisionFingerprint: audit.revisionFingerprint,
  };
  if (sleepPrecisionDigest(binding, evidence.supports) !== audit.digest)
    return unavailable('support_mismatch');

  return {
    ...binding,
    status: 'verified',
    policyVersion: audit.policyVersion,
    digest: audit.digest,
    seconds: evidence.seconds,
    captures: [...evidence.supports]
      .sort(byRawId)
      .map(({ rawId, capture }) => ({ rawId, capture })),
  };
}

export function validateSleepPrecision(
  row: SleepFactRow,
  personId: string,
): SleepPrecision {
  const supplied = row.precision;
  if (!supplied || supplied.status !== 'verified') {
    const evidence = verifySleepPrecisionAudit(row, personId, null);
    if (
      supplied?.reason === 'support_mismatch' &&
      evidence.status === 'unavailable' &&
      evidence.reason === 'revision_unconfirmed'
    )
      return supplied;
    return evidence;
  }

  const expected = verifySleepPrecisionAudit(row, personId, supplied);
  if (
    expected.status !== 'verified' ||
    supplied.personId !== personId ||
    supplied.factId !== row.id ||
    supplied.localDate !== expected.localDate ||
    supplied.seconds?.numerator !== expected.seconds.numerator ||
    supplied.seconds?.denominator !== expected.seconds.denominator ||
    !Array.isArray(supplied.captures) ||
    supplied.captures.length !== expected.captures.length
  )
    return unavailable('support_mismatch');

  const captures = new Map(
    expected.captures.map(({ rawId, capture }) => [rawId, capture]),
  );
  for (const candidate of supplied.captures) {
    const capture = captures.get(candidate?.rawId);
    const decoded = decodeSleepCapture(candidate?.capture);
    if (
      !capture ||
      !decoded ||
      JSON.stringify(captureIdentity(decoded)) !==
        JSON.stringify(captureIdentity(capture))
    )
      return unavailable('support_mismatch');
    captures.delete(candidate.rawId);
  }
  return expected;
}
