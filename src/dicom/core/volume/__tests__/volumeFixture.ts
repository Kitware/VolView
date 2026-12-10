import { expect } from 'vitest';
import {
  sliceDataset,
  type SliceOptions,
} from '../../collections/__tests__/sliceFixture';
import { instanceFor } from '@/tests/dicomDataset';
import {
  decodingWith,
  plannedUpdate,
  type WholeInstanceDecode,
} from '@/tests/dicomVolumeFixtures';
import { createDicomRuntime } from '../../runtime/createDicomRuntime';
import type { CodecLane } from '../../runtime/codecDecoder';
import type { CodecWorkerJob } from '../../pixels/codecFrames';
import { decodeNativeFramesJob } from '../../pixels/nativeFrame';
import { loadVolume } from '../loadVolume';
import type { Instance } from '../../instance/readInstance';
import { fromBlob } from '../../source/byteSource';
import { allocateVolume, type Volume } from '../allocateVolume';

export const PIXELS_PER_SLICE = 16;

const PIXEL_TAGS = {
  '0028|0101': '16',
  '0028|0103': '0',
  '0028|0030': '0.5\\0.5',
};

/** A 4x4 slice at z = value whose source bytes spell its pixel value. */
export const pixelSlice = (value: number, options: SliceOptions = {}) =>
  instanceFor(
    sliceDataset({
      sop: `pixel-${value}`,
      z: value,
      ...options,
      tags: { ...PIXEL_TAGS, ...options.tags },
    }),
    fromBlob(new Blob([String(value)]))
  );

export const allocated = (members: Instance[], previous?: Volume) =>
  allocateVolume(plannedUpdate(members), previous);

/** Codec lanes that record every job and decode native ones in place. */
export const inPlaceLanes = () => {
  const jobs: CodecWorkerJob[] = [];
  const createLane = (): CodecLane => ({
    run: async (job) => {
      jobs.push(job);
      if (job.codec !== 'native') throw new Error(`No ${job.codec} codec here`);
      return decodeNativeFramesJob(job);
    },
    reset: () => {},
  });
  return { jobs, createLane };
};

/** A runtime whose codec lanes decode only native frames; the caller disposes it. */
export const nativeRuntime = (createLane = inPlaceLanes().createLane) =>
  createDicomRuntime({}, createLane);

/** Loads every slice of `volume`, each decoding through `decode`. */
export async function loadAll(
  volume: Volume,
  decode: WholeInstanceDecode,
  decodeConcurrency?: number
) {
  const runtime = createDicomRuntime({
    ...decodingWith(decode),
    decodeConcurrency,
  });
  try {
    const updates = loadVolume(volume, {
      runtime,
      signal: new AbortController().signal,
    });
    for await (const update of updates) expect(update).toHaveProperty('range');
  } finally {
    runtime.dispose();
  }
}

/** The slice a source written by `pixelSlice` decodes to. */
export const slicePixels = (bytes: Uint8Array) => {
  const value = Number(new TextDecoder().decode(bytes));
  return {
    value,
    size: [4, 4, 1] as const,
    data: new Uint16Array(PIXELS_PER_SLICE).fill(value),
    components: 1,
  };
};

/** Decodes a source written by `pixelSlice`, recording each value it decodes. */
export const valueDecoder =
  (decoded: number[] = []): WholeInstanceDecode =>
  async ({ bytes }) => {
    const { value, ...pixels } = slicePixels(bytes);
    decoded.push(value);
    return pixels;
  };

/** The first sample of every slice, or undefined where none is loaded yet. */
export const sliceValues = (volume: Volume) =>
  Array.from(volume.loaded, (isLoaded, slice) =>
    isLoaded !== 0 ? volume.data[slice * PIXELS_PER_SLICE] : undefined
  );
