import * as Comlink from 'comlink';
import type { DicomDataset } from '../metadata/dicomDataset';
import type { DicomDatasetWorker } from '../metadata/readDicomDataset.worker';
import { abortError } from '../utils';
import { createComlinkLane } from './comlinkLane';
import { createLanePool } from './lanePool';

const WORKER_COUNT = 2;

const createDatasetWorker = () =>
  new Worker(
    new URL('../metadata/readDicomDataset.worker.ts', import.meta.url),
    { type: 'module' }
  );

/**
 * Owns parser workers. `read` takes the bytes' buffer, which moves to a
 * worker without a copy and is detached; the caller hands over bytes nothing
 * else reads.
 */
export function createMetadataReader(createWorker?: () => Worker) {
  if (typeof Worker === 'undefined' && !createWorker)
    return {
      read: async (bytes: Uint8Array) =>
        (await import('../metadata/readDataset')).readPublicDataset(bytes),
      dispose: () => {},
    };
  const pool = createLanePool(
    Array.from({ length: WORKER_COUNT }, () =>
      createComlinkLane<DicomDatasetWorker, Uint8Array, DicomDataset>(
        createWorker ?? createDatasetWorker,
        'DICOM metadata',
        (remote, bytes) =>
          remote.readPublicDataset(Comlink.transfer(bytes, [bytes.buffer]))
      )
    )
  );
  // An aborted header read stops waiting; its parse finishes in the worker.
  const unabortable = new AbortController().signal;
  const read = (bytes: Uint8Array) => pool.run(bytes, unabortable);
  const dispose = (reason: unknown = abortError('Metadata reader disposed')) =>
    pool.dispose(reason);
  return { read, dispose };
}
