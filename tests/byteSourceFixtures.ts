import type { ByteSource } from '@/src/dicom/core/source/byteSource';

/** Hands out bytes a chunk at a time and counts what readers pulled and canceled. */
export const trackedSource = (bytes: Uint8Array, chunkSize = bytes.length) => {
  const stats = { reads: 0, delivered: 0, canceled: 0 };
  const source: ByteSource = {
    read: () => {
      stats.reads += 1;
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          const chunk = bytes.slice(offset, offset + chunkSize);
          offset += chunk.length;
          stats.delivered += chunk.length;
          controller.enqueue(chunk);
        },
        cancel: () => {
          stats.canceled += 1;
        },
      });
    },
  };
  return { source, stats };
};

/** A source whose bytes never arrive; it reports when it is pulled and canceled. */
export const hangingSource = () => {
  const pulled = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<unknown>();
  const reads: AbortSignal[] = [];
  const source: ByteSource = {
    read: (signal) => {
      reads.push(signal);
      return new ReadableStream<Uint8Array>({
        pull: () => {
          pulled.resolve();
          return new Promise<void>(() => {});
        },
        cancel: (reason) => canceled.resolve(reason),
      });
    },
  };
  return {
    source,
    pulled: pulled.promise,
    canceled: canceled.promise,
    /** The signal of each read, in order. */
    reads,
  };
};

/** Fails every read, as an expired URL or an unreadable file does. */
export const unreadableSource: ByteSource = {
  read: () =>
    new ReadableStream({
      start: (controller) => controller.error(new Error('unreadable')),
    }),
};
