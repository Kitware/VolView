import type { Fetcher } from '@/src/core/streaming/types';
import { httpStatusMessage } from '@/src/dicom/core/source/byteSource';

type FetchFunction = typeof fetch;

type CachedStreamFetcherRequestInit = RequestInit & {
  fetch?: FetchFunction;
};

export const StopSignal = Symbol('StopSignal');

type Connection = { request: AbortController; opened: Promise<void> };

const DONE: ReadableStreamReadDoneResult<Uint8Array> = {
  done: true,
  value: undefined,
};

/**
 * Downloads a URL once and replays what has arrived, from the start, to every
 * stream it hands out.
 */
export class CachedStreamFetcher implements Fetcher {
  private fetch: FetchFunction;
  private open = false;
  private request?: AbortController;
  private connection?: Connection;
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private pending?: Promise<ReadableStreamReadResult<Uint8Array>>;

  public contentType = '';
  public contentDisposition = '';

  constructor(
    private url: RequestInfo | URL,
    private init?: CachedStreamFetcherRequestInit
  ) {
    const fetchFn = init?.fetch ?? globalThis.fetch;
    this.fetch = (input, options) => fetchFn(input, options);
  }

  get connected() {
    return this.open;
  }

  /** Resolves once the response arrives, also for a call made while it is on its way. */
  connect() {
    if (!this.open) {
      this.open = true;
      this.chunks = [];
      const request = new AbortController();
      this.request = request;
      this.connection = { request, opened: this.openResponse(request) };
    }
    return this.connection!.opened;
  }

  private async openResponse(request: AbortController) {
    try {
      const response = await this.fetch(new Request(this.url), {
        ...this.init,
        signal: request.signal,
      });
      if (response.status !== 200) {
        const url = this.url instanceof Request ? this.url.url : this.url;
        throw new Error(httpStatusMessage(response.status, url));
      }
      if (!response.body) throw new Error('Did not receive a response body');
      // Closed while the response was on its way.
      if (this.request !== request) {
        response.body.cancel().catch(() => {});
        return;
      }
      this.contentType = response.headers.get('content-type') ?? '';
      this.contentDisposition =
        response.headers.get('content-disposition') ?? '';
      this.reader = response.body.getReader();
    } catch (error) {
      // Aborted with the error, so streams waiting on it error too.
      if (this.request === request) {
        this.open = false;
        this.release(error);
      }
      throw error;
    }
  }

  close() {
    this.open = false;
    this.release();
  }

  getStream() {
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (
          !this.open ||
          (index === this.chunks.length && (await this.readNext()).done)
        ) {
          controller.close();
          return;
        }
        controller.enqueue(this.chunks[index++]);
      },
    });
  }

  async blob() {
    await this.connect();
    await this.getStream().pipeTo(new WritableStream());
    return new Blob(this.chunks, { type: this.contentType });
  }

  // A pooled fetch holds its request until the caller's signal aborts.
  private release(reason: unknown = StopSignal) {
    this.reader = undefined;
    this.request?.abort(reason);
    this.request = undefined;
  }

  // A stream pulled while connecting waits for the response; one whose
  // connection was closed ends, and one whose connection failed errors.
  private async readNext(): Promise<ReadableStreamReadResult<Uint8Array>> {
    const { connection } = this;
    if (connection)
      await connection.opened.catch((error) => {
        if (connection.request.signal.reason !== StopSignal) throw error;
      });
    const { reader } = this;
    if (!reader) return DONE;
    this.pending ??= reader
      .read()
      .then((result) => {
        if (result.done) this.release();
        else this.chunks.push(result.value as Uint8Array<ArrayBuffer>);
        return result;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
}
