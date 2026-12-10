import { StopSignal } from '@/src/core/streaming/cachedStreamFetcher';
import type { Fetcher } from '@/src/core/streaming/types';
import { FILE_EXT_TO_MIME } from '@/src/io/mimeTypes';

/** A fetcher over bytes held in memory, served in one chunk. */
export const bytesFetcher = (
  bytes: Uint8Array,
  contentType = FILE_EXT_TO_MIME.dcm
) => {
  let abortController: AbortController | undefined;

  const fetcher: Fetcher = {
    connect: async () => {
      abortController ??= new AbortController();
    },
    getStream: () => {
      let done = false;
      return new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (done) {
            controller.close();
            return;
          }
          done = true;
          controller.enqueue(bytes);
        },
      });
    },
    blob: async () => new Blob([bytes as BlobPart], { type: contentType }),
    close: () => {
      abortController?.abort(StopSignal);
    },
    get connected() {
      return !!abortController;
    },
    contentType,
  };
  return fetcher;
};
