export type Awaitable<T> = T | Promise<T>;

const isPadding = (char: string) => char === '\0' || char.trim() === '';

/** Boundary padding accepted by numeric readers, without changing the stored text. */
export const trimDicomPadding = (value: string) => {
  // Index scans stay linear, where an end-anchored regex retries every space.
  let start = 0;
  let end = value.length;
  while (start < end && isPadding(value[start])) start += 1;
  while (end > start && isPadding(value[end - 1])) end -= 1;
  return value.slice(start, end);
};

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

/** Bound on one `String.fromCharCode` spread, which is an argument list. */
const SPREAD_LIMIT = 4096;

/** One code unit per byte, bytes above 0x7f included. */
/** The bytes alone in their buffer, copied only when they share one. */
export const ownedBytes = (bytes: Uint8Array) =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();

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

// DS and IS are decimal text, so hex, Infinity and NaN, which Number() reads, are malformed.
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * The numbers of a multi-valued DS or IS, or undefined when any part is blank
 * or not a finite decimal. `limit` reads only the leading parts.
 */
export const parseDicomNumbers = (text: string | undefined, limit?: number) => {
  if (text === undefined || trimDicomPadding(text) === '') return undefined;
  const values = text
    .split('\\', limit)
    .map(trimDicomPadding)
    .map((part) => (DECIMAL.test(part) ? Number(part) : NaN));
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
