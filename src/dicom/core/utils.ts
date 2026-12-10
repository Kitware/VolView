export type Awaitable<T> = T | Promise<T>;

const trimWhere = (
  value: string,
  isPad: (char: string) => boolean,
  leading = true
) => {
  // Index scans stay linear, where an end-anchored regex retries every space.
  let start = 0;
  let end = value.length;
  while (leading && start < end && isPad(value[start])) start += 1;
  while (end > start && isPad(value[end - 1])) end -= 1;
  return value.slice(start, end);
};

const isPadding = (char: string) => char === '\0' || char.trim() === '';

/**
 * Any whitespace or NUL at either end, for numeric readers and for raw header
 * bytes, which have not been through `stripPadding`.
 */
export const trimDicomPadding = (value: string) => trimWhere(value, isPadding);

/**
 * VRs whose leading spaces are kept: PS3.5 Table 6.2-1 makes them significant
 * in LT, ST and UT, pads UC on the trailing side only, and does not allow them
 * in UR. pydicom 3.0.2 keeps them in all five too.
 */
const LEADING_SPACE_VRS = new Set(['LT', 'ST', 'UT', 'UC', 'UR']);

// Writers pad text with a space and a UI with a NUL, and some pad text with a
// NUL. Other whitespace, such as a line break ending an LT, is content.
const isPadByte = (char: string) => char === ' ' || char === '\0';

/**
 * One text value without its padding: trailing spaces and NULs, and leading
 * ones unless the VR keeps them.
 */
export const stripPadding = (vr: string, value: string) =>
  trimWhere(value, isPadByte, !LEADING_SPACE_VRS.has(vr));

export const ensureError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

// Reduced rather than spread: a batch can hold more values than a call takes arguments.
export const lowest = (values: readonly number[]) =>
  values.reduce((low, value) => Math.min(low, value), Infinity);
export const highest = (values: readonly number[]) =>
  values.reduce((high, value) => Math.max(high, value), -Infinity);

export function concatBytes(
  parts: readonly Uint8Array[],
  length = parts.reduce((total, part) => total + part.length, 0)
) {
  const out = new Uint8Array(length);
  parts.reduce((offset, part) => {
    if (offset >= length) return offset;
    const slice = part.subarray(0, length - offset);
    out.set(slice, offset);
    return offset + slice.length;
  }, 0);
  return out;
}

/** A DataView over exactly the bytes a view covers. */
export const dataViewOf = (bytes: ArrayBufferView) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The bytes a typed array or view covers, viewed rather than copied. */
export const bytesOf = (view: ArrayBufferView) =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

/** Bound on one `String.fromCharCode` spread, which is an argument list. */
const SPREAD_LIMIT = 4096;

/** The bytes alone in their buffer, copied only when they share one. */
export const ownedBytes = (bytes: Uint8Array) =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();

/** One code unit per byte, bytes above 0x7f included. */
export const toAscii = (bytes: Uint8Array, { ignoreNulls = false } = {}) => {
  const kept = ignoreNulls ? bytes.filter((byte) => byte !== 0) : bytes;
  let text = '';
  for (let i = 0; i < kept.length; i += SPREAD_LIMIT)
    text += String.fromCharCode(...kept.subarray(i, i + SPREAD_LIMIT));
  return text;
};

/** Starts a generator and returns a function that feeds it one value per step. */
export function asCoroutine<T, R, N>(gen: Generator<T, R, N>) {
  const result = gen.next();
  if (result.done) return () => result;
  return (value: N): IteratorResult<T, R> => gen.next(value);
}

export const numberOr = (value: string | undefined, fallback: number) => {
  const text = trimDicomPadding(value ?? '');
  const number = Number(text);
  return text && Number.isFinite(number) ? number : fallback;
};

// DS and IS are decimal text, so hex, Infinity and NaN, which Number() reads,
// are malformed. pydicom's DS pattern is the same.
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const decimalOrNaN = (part: string) => {
  const text = trimDicomPadding(part);
  const value = DECIMAL.test(text) ? Number(text) : NaN;
  return Number.isFinite(value) ? value : NaN;
};

/**
 * Each part of a multi-valued DS or IS, NaN where a part is blank or not a
 * finite decimal, so one bad part leaves the others readable. Absent text is
 * one blank part. `limit` reads only the leading parts.
 */
export const dicomNumberParts = (text: string | undefined, limit?: number) =>
  (text ?? '').split('\\', limit).map(decimalOrNaN);

/**
 * The numbers of a multi-valued DS or IS, or undefined when any part is blank
 * or not a finite decimal. `limit` reads only the leading parts.
 */
export const parseDicomNumbers = (text: string | undefined, limit?: number) => {
  const values = dicomNumberParts(text, limit);
  return values.every(Number.isFinite) ? values : undefined;
};

/**
 * A controller that aborts as soon as any parent signal does, with its reason.
 * `release` detaches it from long-lived parents once its work is done.
 */
export function linkedController(...signals: AbortSignal[]) {
  const controller = new AbortController();
  const onAbort = (event: Event) =>
    controller.abort((event.target as AbortSignal).reason);
  const release = () =>
    signals.forEach((signal) => signal.removeEventListener('abort', onAbort));
  const aborted = signals.find((signal) => signal.aborted);
  if (aborted) controller.abort(aborted.reason);
  else
    signals.forEach((signal) =>
      signal.addEventListener('abort', onAbort, { once: true })
    );
  controller.signal.addEventListener('abort', release, { once: true });
  return { controller, release };
}

// A message task, unlike a nested timer, is not clamped to 4 ms.
export const nextTask = () =>
  new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(undefined);
  });

export const abortError = (message: string) =>
  new DOMException(message, 'AbortError');

/** Settles with the signal's reason on abort, without stopping the work itself. */
export function untilAborted<T>(operation: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    operation
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', aborted));
    if (signal.aborted) aborted();
  });
}

/** Memoizes `compute` per key object, for as long as the key lives. */
export function cachedBy<K extends object, V>(compute: (key: K) => V) {
  const cache = new WeakMap<K, V>();
  return (key: K) => {
    if (cache.has(key)) return cache.get(key) as V;
    const value = compute(key);
    cache.set(key, value);
    return value;
  };
}

/** Runs an operation under a signal that aborts with any of `signals`. */
export async function withLinkedSignal<T>(
  signals: AbortSignal[],
  operation: (signal: AbortSignal) => Promise<T>
) {
  const { controller, release } = linkedController(...signals);
  try {
    return await untilAborted(operation(controller.signal), controller.signal);
  } finally {
    release();
  }
}
