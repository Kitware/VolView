import { DicomMetaLoader } from '@/src/core/streaming/dicom/dicomMetaLoader';
import { RequestPool } from '@/src/core/streaming/requestPool';
import { CachedStreamFetcher } from '@/src/core/streaming/cachedStreamFetcher';
import { buildSyntheticDicom } from '@/tests/specs/syntheticDicom';
import { describe, it, expect } from 'vitest';

const ROWS = 128;
const COLS = 256;
// 16-bit samples, so 64 KiB of pixel data follow the metadata.
const PIXEL_DATA_BYTES = ROWS * COLS * 2;
// Tag, VR, reserved bytes and 4-byte length of the PixelData element.
const PIXEL_DATA_HEADER_BYTES = 12;

const file = buildSyntheticDicom({
  studyUid: '1.2.826.0.1.3680043.2.1125.1',
  seriesUid: '1.2.826.0.1.3680043.2.1125.1.1',
  sopUid: '1.2.826.0.1.3680043.2.1125.1.1.1',
  instanceNumber: 1,
  imageOrientationPatient: [1, 0, 0, 0, 1, 0],
  imagePositionPatient: [0, 0, 0],
  rows: ROWS,
  cols: COLS,
});

// PixelData is the last element, so everything before it is metadata.
const METADATA_BYTES = file.length - PIXEL_DATA_HEADER_BYTES - PIXEL_DATA_BYTES;
// The loader stops once it has seen the 4-byte PixelData tag.
const BYTES_TO_PIXEL_DATA_TAG = METADATA_BYTES + 4;

// Serves the file as one response whose body arrives in fixed-size chunks.
const chunkedFetch =
  (bytes: Uint8Array, chunkSize: number): typeof fetch =>
  async () => {
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
        offset += chunkSize;
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-length': String(bytes.length) },
    });
  };

describe('dicomMetaLoader', () => {
  it.each([
    ['many small chunks', 64],
    ['a chunk boundary inside the PixelData tag', METADATA_BYTES + 2],
    ['metadata within the first chunk', 4096],
  ])('should load only metadata (%s)', async (_, chunkSize) => {
    const pool = new RequestPool(1, chunkedFetch(file, chunkSize));
    const fetcher = new CachedStreamFetcher('https://example.test/image.dcm', {
      fetch: pool.fetch,
    });
    const loader = new DicomMetaLoader(fetcher, () => []);
    await loader.load();

    const downloaded = fetcher.cachedChunks.reduce(
      (sum, chunk) => sum + chunk.length,
      0
    );
    const neededChunkBytes =
      Math.ceil(BYTES_TO_PIXEL_DATA_TAG / chunkSize) * chunkSize;
    expect(downloaded).toBeGreaterThanOrEqual(neededChunkBytes);
    // Allow one chunk of stream read-ahead, but no further into the pixel data.
    expect(downloaded).toBeLessThanOrEqual(neededChunkBytes + chunkSize);

    // The metadata blob is everything before PixelData, followed by an empty
    // 12-byte PixelData element.
    const metaBlob = new Uint8Array(await loader.metaBlob!.arrayBuffer());
    expect(metaBlob.length).toBe(METADATA_BYTES + 12);
    expect(metaBlob.subarray(0, METADATA_BYTES)).toEqual(
      file.subarray(0, METADATA_BYTES)
    );
  });
});
