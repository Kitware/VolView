import {
  bytesOf,
  concatBytes,
  highest,
  linkedController,
  lowest,
} from '../utils';
import { parseContentRangeHeader } from './parseContentRangeHeader';

const HTTP_STATUS_OK = 200;
const HTTP_STATUS_PARTIAL_CONTENT = 206;
const HTTP_STATUS_REQUEST_TIMEOUT = 408;
const HTTP_STATUS_REQUESTED_RANGE_NOT_SATISFIABLE = 416;
const HTTP_STATUS_TOO_MANY_REQUESTS = 429;

/** An HTTP response a read could not use, with its status. */
class HttpStatusError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * A request that failed in transit: fetch rejected, or the response body
 * broke off. Keeps the original message, and the original error as `cause`.
 */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'NetworkError';
  }
}

/**
 * Runs one step of a request, tagging what it throws as a NetworkError. Fetch
 * reports a network failure as a TypeError just like a bug would, so only
 * errors from the fetch call and the body reads are tagged. An abort is left
 * as it is.
 */
async function inTransit<T>(signal: AbortSignal, step: () => Promise<T>) {
  try {
    return await step();
  } catch (error) {
    if (signal.aborted || (error as Error | undefined)?.name === 'AbortError')
      throw error;
    throw new NetworkError(error);
  }
}

/**
 * Whether a failed read may succeed if asked again: a network failure, a 5xx,
 * or a 408 or 429. Any other failure, such as a 404, a file that cannot be
 * read, a malformed response or an error in the code, would fail the same
 * way again.
 */
export const retryMayHelp = (error: unknown) =>
  error instanceof NetworkError ||
  (error instanceof HttpStatusError &&
    (error.status >= 500 ||
      error.status === HTTP_STATUS_REQUEST_TIMEOUT ||
      error.status === HTTP_STATUS_TOO_MANY_REQUESTS));

/** Most times a read is tried when each attempt fails in a way a retry may fix. */
const READ_ATTEMPTS = 3;

/**
 * A quarter to half a second, then half a second to a second, spread so reads
 * that failed together, as when a server sheds load, do not all ask again at
 * once.
 */
const backoff = (retry: number) =>
  500 * 2 ** (retry - 1) * (0.5 + Math.random() / 2);

/** Waits `ms`, or rejects with the signal's reason once it aborts. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });

export type RetryOptions = {
  /** Stops the pause before a retry, rejecting with its reason. */
  signal: AbortSignal;
  /** Most attempts in all; defaults to three. */
  attempts?: number;
  /** Milliseconds to wait before retry `retry` of a read, the first being 1. */
  retryDelay?: (retry: number) => number;
  /** Whether a failure is worth asking again; defaults to `retryMayHelp`. */
  shouldRetry?: (error: unknown) => boolean;
};

/**
 * Runs `read`, and again after a pause while it fails in a way a retry may
 * fix, up to `attempts` times in all. `read` is told which attempt it makes,
 * the first being 1. Rejects with the last failure.
 */
export async function readRetrying<T>(
  read: (attempt: number) => Promise<T>,
  {
    signal,
    attempts = READ_ATTEMPTS,
    retryDelay = backoff,
    shouldRetry = retryMayHelp,
  }: RetryOptions
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read(attempt);
    } catch (error) {
      if (attempt >= attempts || !shouldRetry(error)) throw error;
      await sleep(retryDelay(attempt), signal);
    }
  }
}

/** Half-open byte interval; an absent end reads to the last byte. */
export type ByteRange = { start: number; end?: number };

/**
 * Where an instance's bytes come from. Every read opens a fresh stream that
 * the signal or a cancel closes; nothing stays open or cached between reads.
 */
export type ByteSource = {
  read: (signal: AbortSignal, range?: ByteRange) => ReadableStream<Uint8Array>;
  /**
   * Whether a ranged read costs only its range. Absent means it does; a
   * source that learns it from responses says `unknown` until one arrives.
   */
  rangeSupport?: () => RangeSupport;
  /** Total bytes, when known before reading, so a whole read asks for one slice. */
  size?: number;
  /** What messages call the source, such as its file name or URL; never an identity. */
  name?: string;
};

type RangeSupport = 'unknown' | 'honored' | 'ignored';

/** Enough that a header rarely needs a second slice. */
const OPEN_READ_FIRST_SLICE = 64 * 1024;

const rangeLength = (range?: ByteRange) =>
  range?.end === undefined ? Infinity : Math.max(0, range.end - range.start);

export const fromBlob = (
  blob: Blob,
  { name }: Pick<ByteSource, 'name'> = {}
): ByteSource => ({
  name,
  size: blob.size,
  read: (signal, range) => {
    let offset = range?.start ?? 0;
    const end = Math.min(blob.size, offset + rangeLength(range));
    // Every slice costs a turn of the calling thread. A range with an end is
    // wanted whole; an open read may stop early, so it starts small and doubles.
    let step = range?.end === undefined ? OPEN_READ_FIRST_SLICE : end - offset;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        signal.throwIfAborted();
        if (offset >= end) {
          controller.close();
          return;
        }
        const next = Math.min(end, offset + step);
        step *= 2;
        const bytes = new Uint8Array(
          await blob.slice(offset, next).arrayBuffer()
        );
        signal.throwIfAborted();
        offset = next;
        controller.enqueue(bytes);
      },
    });
  },
});

/** Drops `skip` leading bytes and stops after `length` bytes. */
function sliceStream(
  stream: ReadableStream<Uint8Array>,
  skip: number,
  length = Infinity
) {
  const reader = stream.getReader();
  let toSkip = skip;
  let remaining = length;
  // A pull that enqueues nothing is not called again, so skip inside one pull.
  const nextKept = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      const dropped = Math.min(toSkip, value.length);
      toSkip -= dropped;
      if (dropped < value.length)
        return value.subarray(dropped, dropped + remaining);
    }
  };
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const kept = remaining > 0 ? await nextKept() : undefined;
      if (!kept) {
        controller.close();
        reader.cancel().catch(() => {});
        return;
      }
      remaining -= kept.length;
      controller.enqueue(kept);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

const rangeHeader = ({ start, end }: ByteRange) =>
  `bytes=${start}-${end === undefined ? '' : end - 1}`;

// Content-Range is often not CORS-exposed; a 206 without it starts where asked.
function partialContentStart(response: Response, range: ByteRange) {
  const contentRange = parseContentRangeHeader(
    response.headers.get('content-range')
  );
  if (contentRange.type === 'empty-range') return range.start;
  if (contentRange.type !== 'range')
    throw new Error('Invalid content-range header');
  if (contentRange.start > range.start)
    throw new Error('The server answered a range that starts too late');
  return contentRange.start;
}

/**
 * Whether a 200 to a Range request holds only the range: its length is the
 * range's and the range starts past the first byte, which no whole file of
 * that length could. A cache entry left by a canceled read was said to be
 * answered so in Chrome.
 */
const holdsOnlyRange = (response: Response, range: ByteRange) => {
  const length = response.headers.get('content-length');
  return (
    response.status === HTTP_STATUS_OK &&
    range.start > 0 &&
    range.end !== undefined &&
    length !== null &&
    Number(length) === rangeLength(range)
  );
};

/** How a response answered: a 206, a 200 holding only the range, or the whole file. */
type RangeAnswer = 'partial' | 'range' | 'whole';

function rangeAnswer(response: Response, range?: ByteRange): RangeAnswer {
  if (!range) return 'whole';
  if (response.status === HTTP_STATUS_PARTIAL_CONTENT) return 'partial';
  return holdsOnlyRange(response, range) ? 'range' : 'whole';
}

function rangedBody(
  response: Response,
  answer: RangeAnswer,
  range?: ByteRange
) {
  if (!response.body) throw new Error('Did not receive a response body');
  const start = range?.start ?? 0;
  let bodyStart = 0;
  if (range && answer === 'partial')
    bodyStart = partialContentStart(response, range);
  else if (answer === 'range') bodyStart = start;
  return sliceStream(response.body, start - bodyStart, rangeLength(range));
}

type UrlSourceOptions = Pick<ByteSource, 'name'> & {
  fetch?: typeof fetch;
};

/** The URL without its query or fragment, which can hold a signature or token. */
function withoutQuery(url: string | URL) {
  try {
    const bare = new URL(url);
    bare.search = '';
    bare.hash = '';
    return bare.href;
  } catch {
    return String(url).split(/[?#]/)[0];
  }
}

/**
 * The message for an HTTP error status, without the URL's query or fragment.
 * The full URL goes only to the console; the message reaches the screen.
 */
export function httpStatusMessage(status: number, url: string | URL) {
  console.warn(`HTTP ${status} for ${url}`);
  return `HTTP ${status} for ${withoutQuery(url)}`;
}

function assertReadableStatus(response: Response, url: string | URL) {
  if (
    response.status === HTTP_STATUS_OK ||
    response.status === HTTP_STATUS_PARTIAL_CONTENT
  )
    return;
  response.body?.cancel().catch(() => {});
  const { status } = response;
  if (status === HTTP_STATUS_REQUESTED_RANGE_NOT_SATISFIABLE)
    throw new HttpStatusError('Range could not be satisfied', status);
  throw new HttpStatusError(httpStatusMessage(status, url), status);
}

/**
 * Asks for a range with an HTTP Range request. A server that ignores Range
 * answers 200 with the whole body, which is then skipped and cut to size;
 * `rangeSupport` reports what the latest ranged response showed.
 *
 * Some hosts answer a plain request but fail every ranged one in transit, as
 * when the browser cannot decode a range of a gzip-encoded file or a
 * preflight refuses the Range header. So the first ranged request that fails
 * so, before any has been honored, asks once more without Range; if that
 * answers, the source reads whole files from then on.
 */
export const fromUrl = (
  url: string | URL,
  options: UrlSourceOptions = {}
): ByteSource => {
  const fetchFn =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let rangeSupport: RangeSupport = 'unknown';
  /** Whether a plain request was tried after a ranged one failed in transit. */
  let askedWithoutRange = false;
  /** Whether ranged requests fail here while plain ones work. */
  let rangeless = false;
  const request = (signal: AbortSignal, range?: ByteRange) =>
    inTransit(signal, () =>
      // Ranged reads use the HTTP cache. Chrome was reported to answer a
      // Range from a cache entry an earlier canceled read left behind with
      // status 200 and only the range's bytes. That did not reproduce in
      // Chromium 159; `holdsOnlyRange` reads such an answer as the range, not
      // as a server that ignored Range.
      fetchFn(
        url,
        range ? { headers: { Range: rangeHeader(range) }, signal } : { signal }
      )
    );
  const withoutRange = async (signal: AbortSignal, failure: unknown) => {
    askedWithoutRange = true;
    const response = await request(signal).catch((error) => {
      if (signal.aborted) throw error;
      return undefined;
    });
    if (response?.status !== HTTP_STATUS_OK) {
      response?.body?.cancel().catch(() => {});
      throw failure;
    }
    rangeless = true;
    rangeSupport = 'ignored';
    return response;
  };
  const rangedResponse = async (signal: AbortSignal, range: ByteRange) => {
    if (rangeless) return request(signal);
    try {
      return await request(signal, range);
    } catch (error) {
      if (
        !(error instanceof NetworkError) ||
        signal.aborted ||
        askedWithoutRange ||
        rangeSupport === 'honored'
      )
        throw error;
      return withoutRange(signal, error);
    }
  };
  const open = async (signal: AbortSignal, range?: ByteRange) => {
    const response = await (range
      ? rangedResponse(signal, range)
      : request(signal));
    assertReadableStatus(response, url);
    const answer = rangeAnswer(response, range);
    if (range && !rangeless) {
      if (answer === 'partial') rangeSupport = 'honored';
      else if (answer === 'whole') rangeSupport = 'ignored';
    }
    return rangedBody(response, answer, range).getReader();
  };
  return {
    name: options.name,
    rangeSupport: () => rangeSupport,
    read: (signal, range) => {
      const { controller } = linkedController(signal);
      const opened = open(controller.signal, range);
      // Abort is how a pooled fetch learns it is done, failed reads included.
      const abort = () => controller.abort();
      // Observed here so a stream nobody pulls does not reject unhandled.
      opened.catch(abort);
      const pull = async (
        stream: ReadableStreamDefaultController<Uint8Array>
      ) => {
        const reader = await opened;
        const { done, value } = await inTransit(controller.signal, () =>
          reader.read()
        );
        if (!done) {
          stream.enqueue(value);
          return;
        }
        abort();
        stream.close();
      };
      return new ReadableStream<Uint8Array>({
        pull: (stream) =>
          pull(stream).catch((error) => {
            abort();
            throw error;
          }),
        cancel: async (reason) => {
          controller.abort(reason);
          const reader = await opened.catch(() => undefined);
          await reader?.cancel(reason);
        },
      });
    },
  };
};

/**
 * Collects chunks. A bounded read past its first chunk fills one buffer, so
 * the chunks and their concatenation are never held at once.
 */
function createChunkSink(capacity: number | undefined) {
  let parts: Uint8Array[] = [];
  let into: Uint8Array | undefined;
  let filled = 0;
  const add = (value: Uint8Array) => {
    if (into !== undefined && filled + value.length <= into.length) {
      into.set(value, filled);
      filled += value.length;
      return;
    }
    if (into !== undefined) {
      parts = [into.subarray(0, filled), value];
      into = undefined;
      return;
    }
    parts.push(value);
    filled += value.length;
    if (parts.length === 2 && capacity !== undefined && filled <= capacity) {
      into = concatBytes(parts, capacity);
      parts = [];
    }
  };
  const bytes = () => {
    if (into !== undefined) return into.subarray(0, filled);
    if (parts.length !== 1) return concatBytes(parts);
    // Viewed rather than copied; plain, since a Buffer chunk's slice() shares memory.
    return bytesOf(parts[0]);
  };
  return { add, bytes };
}

/** Reads a whole source, or one range of it, into memory. */
export async function readBytes(
  source: ByteSource,
  signal: AbortSignal,
  range?: ByteRange
) {
  const end = range?.end ?? source.size;
  const bounded = end === undefined ? range : { start: range?.start ?? 0, end };
  const reader = source.read(signal, bounded).getReader();
  const cancel = () => reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const sink = createChunkSink(
      bounded?.end === undefined ? undefined : bounded.end - bounded.start
    );
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      sink.add(value);
    }
    signal.throwIfAborted();
    return sink.bytes();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const sameRange = (left?: ByteRange, right?: ByteRange) =>
  left?.start === right?.start && left?.end === right?.end;

/**
 * Each range's bytes from one read of the span covering them all. An absent
 * range is the whole source, which is then read whole. Equal ranges share one
 * array.
 */
export async function readCovering(
  source: ByteSource,
  signal: AbortSignal,
  ranges: readonly (ByteRange | undefined)[]
): Promise<Uint8Array[]> {
  const [first] = ranges;
  if (ranges.every((range) => sameRange(range, first))) {
    const bytes = await readBytes(source, signal, first);
    return ranges.map(() => bytes);
  }
  if (ranges.some((range) => range === undefined)) {
    const bytes = await readBytes(source, signal);
    return ranges.map((range) =>
      range ? bytes.subarray(range.start, range.end) : bytes
    );
  }
  const bounded = ranges as readonly ByteRange[];
  const start = lowest(bounded.map((range) => range.start));
  const end = bounded.every((range) => range.end !== undefined)
    ? highest(bounded.map((range) => range.end!))
    : undefined;
  const bytes = await readBytes(source, signal, { start, end });
  return bounded.map((range) =>
    bytes.subarray(
      range.start - start,
      range.end === undefined ? undefined : range.end - start
    )
  );
}
