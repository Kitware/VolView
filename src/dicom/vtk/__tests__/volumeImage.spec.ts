import { describe, expect, it } from 'vitest';
import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { createDicomRuntime } from '../../core/runtime/createDicomRuntime';
import { loadVolume, type VolumeUpdate } from '../../core/volume/loadVolume';
import {
  allocated,
  pixelSlice,
  valueDecoder,
} from '../../core/volume/__tests__/volumeFixture';
import { decodingWith } from '@/tests/dicomVolumeFixtures';
import type { Volume } from '../../core/volume/allocateVolume';
import {
  applyVolumeUpdates,
  sliceThumbnail,
  toVtkImageData,
} from '../volumeImage';

const stack = (values: number[], previous?: Volume) =>
  allocated(
    values.map((z) => pixelSlice(z)),
    previous
  );

const rangeOf = (image: vtkImageData) => [
  ...image.getPointData().getScalars().getRange(0),
];

const imageOf = (
  dimensions: [number, number, number],
  components: number,
  values: Uint8Array | Int16Array | Uint16Array | Float32Array
) => {
  const image = vtkImageData.newInstance();
  image.setDimensions(dimensions);
  image
    .getPointData()
    .setScalars(
      vtkDataArray.newInstance({ numberOfComponents: components, values })
    );
  return image;
};

const rgbImage = (dimensions: [number, number, number], values: number[]) =>
  imageOf(dimensions, 3, new Uint8Array(values));

const thumbnailBytes = (
  image: vtkImageData,
  slice: number,
  options?: Parameters<typeof sliceThumbnail>[2]
) => Array.from(sliceThumbnail(image, slice, options).data);

/** Every update a load of `volume` yields, reading and decoding `concurrency` at a time. */
async function collectUpdates(volume: Volume, concurrency?: number) {
  const runtime = createDicomRuntime({
    ...decodingWith(valueDecoder()),
    decodeConcurrency: concurrency,
  });
  const updates: VolumeUpdate[] = [];
  for await (const update of loadVolume(volume, {
    runtime:
      concurrency === undefined
        ? runtime
        : { ...runtime, readConcurrency: concurrency },
    signal: new AbortController().signal,
  }))
    updates.push(update);
  runtime.dispose();
  return updates;
}

/** Loads one slice at a time, recording the scalar range after each update. */
async function loadRanges(volume: Volume) {
  const image = toVtkImageData(volume);
  const ranges = (await collectUpdates(volume, 1)).map((update) => {
    applyVolumeUpdates(image, [update]);
    return rangeOf(image);
  });
  return { image, ranges };
}

describe('vtk volume adapter', () => {
  it('wraps the volume buffer and geometry without copying', () => {
    const volume = stack([0, 1, 2]);

    const image = toVtkImageData(volume);

    expect(image.getPointData().getScalars().getData()).toBe(volume.data);
    expect(image.getDimensions()).toEqual([4, 4, 3]);
    expect(image.getSpacing()).toEqual([0.5, 0.5, 1]);
    expect(image.getOrigin()).toEqual([0, 0, 0]);
    expect(Array.from(image.getDirection())).toEqual([...volume.direction]);
    image.delete();
  });

  it('starts from a placeholder range until a slice decodes, then widens it', async () => {
    const volume = stack([0, 1, 2, 3, 4]);
    const empty = toVtkImageData(volume);
    expect(rangeOf(empty)).toEqual([0, 255]);
    empty.delete();

    const { image, ranges } = await loadRanges(volume);

    expect(ranges).toEqual([
      [2, 2],
      [0, 2],
      [0, 4],
      [0, 4],
      [0, 4],
    ]);
    image.delete();
  });

  it('replaces the placeholder even when every slice loaded before the first update applies', async () => {
    const volume = stack([300, 301, 302]);
    const image = toVtkImageData(volume);
    const updates = await collectUpdates(volume);

    applyVolumeUpdates(image, updates);

    expect(rangeOf(image)).toEqual([300, 302]);
    image.delete();
  });

  it('starts a grown volume from the range of the slices it carried over', async () => {
    const [one, three] = [pixelSlice(1), pixelSlice(3)];
    const sparse = allocated([one, three]);
    (await loadRanges(sparse)).image.delete();

    const image = toVtkImageData(
      allocated([one, pixelSlice(2), three], sparse)
    );

    expect(rangeOf(image)).toEqual([1, 3]);
    image.delete();
  });

  it('maps a slice by the given window, clamping values outside it', () => {
    const image = imageOf(
      [4, 1, 2],
      1,
      new Int16Array([0, 0, 0, 0, -100, 0, 50, 200])
    );

    expect(thumbnailBytes(image, 1, { window: [0, 100] })).toEqual([
      0, 0, 128, 255,
    ]);
    image.delete();
  });

  it('maps a color slice by its sample depth, not stretched to its own values', () => {
    const eightBit = rgbImage([2, 1, 1], [0, 0, 0, 100, 100, 100]);
    const sixteenBit = imageOf(
      [2, 1, 1],
      3,
      new Uint16Array([0, 0, 0, 32768, 32768, 32768])
    );

    expect(thumbnailBytes(eightBit, 0)).toEqual([0, 100]);
    expect(thumbnailBytes(sixteenBit, 0)).toEqual([0, 128]);
    eightBit.delete();
    sixteenBit.delete();
  });

  it('windows a float color slice, which has no fixed depth, to its own luminance', () => {
    const image = imageOf(
      [2, 1, 1],
      3,
      new Float32Array([0, 0, 0, 100, 100, 100])
    );

    expect(thumbnailBytes(image, 0)).toEqual([0, 255]);
    image.delete();
  });
});
