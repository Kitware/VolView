import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readImageNode } from '@itk-wasm/image-io';
import type { DicomRuntime } from '../../runtime/createDicomRuntime';
import { loadVolume } from '../loadVolume';
import { allocated, nativeRuntime } from './volumeFixture';
import { instanceOf } from '../../pixels/__tests__/pixelFixture';
import { enhancedFixtureBytes } from '@/tests/fixtures/dicom-pages/enhancedFixtures';

// Before 9.1.0, VolView read an Enhanced MR or CT file through ITK's
// readImage and copied its frames into the volume in the order the decoder
// returned them, at the origin and 1 mm apart. A mask saved then names its
// voxels by index, so it lands on the same anatomy now only if each slice
// still holds the frame it held then, even where the frames' positions run
// opposite to the order they are stored in.

const runtimes: DicomRuntime[] = [];
afterEach(() => runtimes.splice(0).forEach((runtime) => runtime.dispose()));

const nativeOnly = () => {
  const runtime = nativeRuntime();
  runtimes.push(runtime);
  return runtime;
};

/** Each slice's first sample, which the fixture fills per frame. */
const sliceValues = (data: ArrayLike<number>, sliceLength: number) =>
  Array.from({ length: data.length / sliceLength }, (_, k) =>
    Number(data[k * sliceLength])
  );

async function decodedByItk(bytes: Uint8Array) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enhanced-order-'));
  const file = path.join(dir, 'enhanced.dcm');
  try {
    fs.writeFileSync(file, bytes);
    const image = await readImageNode(file);
    return sliceValues(
      image.data as ArrayLike<number>,
      image.size[0] * image.size[1]
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function loadedHere(bytes: Uint8Array) {
  const volume = allocated([await instanceOf(bytes)]);
  for await (const update of loadVolume(volume, {
    runtime: nativeOnly(),
    signal: new AbortController().signal,
    retryDelay: () => 0,
  }))
    expect(update).not.toHaveProperty('error');
  return volume;
}

describe('an Enhanced MR file whose frames are stored against their positions', () => {
  const FRAME_VALUES = [20, 120, 220];
  // Stored from the highest slice down.
  const bytes = enhancedFixtureBytes({
    pixelValues: FRAME_VALUES,
    positions: [
      [10, 20, 32],
      [10, 20, 31],
      [10, 20, 30],
    ],
  });

  it('fills each slice with the frame ITK readImage put there', async () => {
    const itk = await decodedByItk(bytes);
    const volume = await loadedHere(bytes);

    expect(itk).toEqual(FRAME_VALUES);
    expect(
      sliceValues(volume.data, volume.dimensions[0] * volume.dimensions[1])
    ).toEqual(itk);
  });

  it('places slice k at the position of stored frame k', async () => {
    const volume = await loadedHere(bytes);

    expect(volume.origin).toEqual([10, 20, 32]);
    expect(volume.spacing[2]).toBe(1);
    expect(volume.direction.slice(6).map((value) => value + 0)).toEqual([
      0, 0, -1,
    ]);
  });
});
