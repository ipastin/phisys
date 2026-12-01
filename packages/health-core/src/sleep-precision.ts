export type ExactFraction = { numerator: string; denominator: string };

export type SleepCaptureProfile = {
  id: string;
  version: string;
  unit: 'h';
  step: ExactFraction;
  mode: 'decimal_hours' | 'ticks';
  maxDigits: number;
};
export type SleepOriginal =
  | { valueText: string; ticksText?: never }
  | { ticksText: string; valueText?: never };
export type ManualSleepCapture = {
  schemaVersion: 'manual-sleep-capture-v1';
  profile: SleepCaptureProfile;
  original: SleepOriginal;
  ticks: string;
};
export type SleepSupportCapture = {
  rawId: string;
  capture: ManualSleepCapture;
};

export function exactFraction(n: bigint, d: bigint): ExactFraction {
  if (d <= 0n) throw new RangeError('A positive denominator is required');
  let a = n < 0n ? -n : n;
  let b = d;
  while (b !== 0n) [a, b] = [b, a % b];
  return { numerator: String(n / a), denominator: String(d / a) };
}

export function compareExact(a: ExactFraction, b: ExactFraction): number {
  const left = BigInt(a.numerator) * BigInt(b.denominator);
  const right = BigInt(b.numerator) * BigInt(a.denominator);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function subtractExact(
  a: ExactFraction,
  b: ExactFraction,
): ExactFraction {
  return exactFraction(
    BigInt(a.numerator) * BigInt(b.denominator) -
      BigInt(b.numerator) * BigInt(a.denominator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
}

export function meanExact(a: ExactFraction, b: ExactFraction): ExactFraction {
  return exactFraction(
    BigInt(a.numerator) * BigInt(b.denominator) +
      BigInt(b.numerator) * BigInt(a.denominator),
    2n * BigInt(a.denominator) * BigInt(b.denominator),
  );
}

function hasKeys(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const maxDigits = 64;
function positiveInteger(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxDigits &&
    /^[1-9]\d*$/.test(value)
  );
}
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 96 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}

export function validateSleepCaptureProfile(
  profile: SleepCaptureProfile,
): SleepCaptureProfile {
  if (
    !hasKeys(profile, ['id', 'version', 'unit', 'mode', 'step', 'maxDigits']) ||
    !identifier(profile.id) ||
    !identifier(profile.version) ||
    profile.unit !== 'h' ||
    (profile.mode !== 'decimal_hours' && profile.mode !== 'ticks') ||
    !Number.isSafeInteger(profile.maxDigits) ||
    profile.maxDigits < 1 ||
    profile.maxDigits > maxDigits ||
    !hasKeys(profile.step, ['numerator', 'denominator']) ||
    !positiveInteger(profile.step.numerator) ||
    !positiveInteger(profile.step.denominator)
  )
    throw new TypeError('Invalid Manual sleep capture profile');
  return {
    id: profile.id,
    version: profile.version,
    unit: 'h',
    mode: profile.mode,
    step: exactFraction(
      BigInt(profile.step.numerator),
      BigInt(profile.step.denominator),
    ),
    maxDigits: profile.maxDigits,
  };
}

// Round the bounded exact ratio once, including binary64 midpoint ties for tick input.
function asHours(n: bigint, d: bigint): number {
  if (n === 0n) return 0;
  let exponent = n.toString(2).length - d.toString(2).length;
  if (exponent >= 0 ? n < d << BigInt(exponent) : n << BigInt(-exponent) < d)
    exponent--;
  const scaled = n << BigInt(52 - exponent);
  let significand = scaled / d;
  const remainder = (scaled % d) * 2n;
  if (remainder > d || (remainder === d && significand % 2n !== 0n))
    significand++;
  return Number(significand) * 2 ** (exponent - 52);
}

export function captureManualSleep(
  profileInput: SleepCaptureProfile,
  original: SleepOriginal,
): { capture: ManualSleepCapture; hours: number } {
  const profile = validateSleepCaptureProfile(profileInput);
  const a = BigInt(profile.step.numerator);
  const b = BigInt(profile.step.denominator);
  let ticks: bigint;
  let source: SleepOriginal;
  if (profile.mode === 'decimal_hours') {
    if (
      !hasKeys(original, ['valueText']) ||
      typeof original.valueText !== 'string' ||
      original.valueText.length > profile.maxDigits + 1 ||
      !/^(0|[1-9]\d*)(\.\d+)?$/.test(original.valueText)
    )
      throw new TypeError('Expected one bounded decimal duration in hours');
    const [whole, decimal = ''] = original.valueText.split('.');
    const digits = whole + decimal;
    if (digits.length > profile.maxDigits)
      throw new RangeError('Duration exceeds profile precision');
    const dividend = BigInt(digits) * b;
    const divisor = 10n ** BigInt(decimal.length) * a;
    if (dividend % divisor !== 0n)
      throw new RangeError('Duration is outside the capture grid');
    ticks = dividend / divisor;
    source = { valueText: original.valueText };
  } else {
    if (
      !hasKeys(original, ['ticksText']) ||
      typeof original.ticksText !== 'string' ||
      original.ticksText.length > profile.maxDigits ||
      !/^(0|[1-9]\d*)$/.test(original.ticksText)
    )
      throw new TypeError('Expected one bounded integer tick count');
    ticks = BigInt(original.ticksText);
    source = { ticksText: original.ticksText };
  }
  const n = ticks * a;
  if (n > 25n * b)
    throw new RangeError('Manual sleep duration must be within 0 to 25 hours');
  return {
    capture: {
      schemaVersion: 'manual-sleep-capture-v1',
      profile,
      original: source,
      ticks: String(ticks),
    },
    hours: asHours(n, b),
  };
}

export function decodeSleepCapture(
  value: unknown,
  hours?: number,
): ManualSleepCapture | undefined {
  if (
    !hasKeys(value, ['schemaVersion', 'profile', 'original', 'ticks']) ||
    value.schemaVersion !== 'manual-sleep-capture-v1'
  )
    return undefined;
  try {
    const decoded = captureManualSleep(
      value.profile as SleepCaptureProfile,
      value.original as SleepOriginal,
    );
    if (
      value.ticks === decoded.capture.ticks &&
      (hours === undefined || hours === decoded.hours)
    )
      return decoded.capture;
  } catch {
    // A stored projection can be malformed or belong to a different schema version.
  }
  return undefined;
}

export function exactSleepSeconds(capture: ManualSleepCapture): ExactFraction {
  return exactFraction(
    BigInt(capture.ticks) * BigInt(capture.profile.step.numerator) * 3600n,
    BigInt(capture.profile.step.denominator),
  );
}
