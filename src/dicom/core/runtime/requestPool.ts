import { createSlots } from './lanePool';
import { abortError, linkedController, untilAborted } from '../utils';

/** A FIFO request pool. Disposal aborts active fetches and rejects queued callers. */
export function createRequestPool(
  poolSize = 24,
  fetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init)
) {
  if (!Number.isInteger(poolSize) || poolSize < 1)
    throw new Error('Request concurrency must be a positive integer');
  const lifetime = new AbortController();
  const slots = createSlots(poolSize);

  /**
   * Queues a fetch. Its signal keeps governing the response body, so the
   * caller aborts it once done reading; until then the request holds its
   * listeners.
   */
  const fetch = (request: RequestInfo | URL, init?: RequestInit) => {
    const source =
      init?.signal ?? (request instanceof Request ? request.signal : undefined);
    const parents = source ? [lifetime.signal, source] : [lifetime.signal];
    const { controller, release } = linkedController(...parents);
    const { signal } = controller;
    const pooled = async () => {
      const slot = await slots.acquire(signal);
      try {
        // Called unbound: a native fetch rejects any other `this`.
        const response = await fetchFn(request, { ...init, signal });
        if (signal.aborted) response.body?.cancel().catch(() => {});
        return response;
      } catch (error) {
        release();
        throw error;
      } finally {
        slots.release(slot);
      }
    };
    return untilAborted(pooled(), signal);
  };

  const dispose = (reason: unknown = abortError('Request pool disposed')) =>
    lifetime.abort(reason);

  return { poolSize, fetch, dispose };
}
