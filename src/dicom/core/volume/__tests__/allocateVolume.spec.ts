import { describe, expect, it } from 'vitest';
import { allocateVolume, loadedRange } from '../allocateVolume';
import { Tags } from '../../metadata/dicomTags';
import {
  allocated,
  loadAll,
  PIXELS_PER_SLICE,
  pixelSlice,
  slicePixels,
  sliceValues,
  valueDecoder,
} from './volumeFixture';
import {
  plannedUpdate,
  type WholeInstanceDecode,
} from '@/tests/dicomVolumeFixtures';
import { readHeader } from '@/tests/dicomSourceFixtures';
import { nativePixelDicom } from '@/tests/nativePixelDicom';
import { ultrasoundRegionSequence } from '@/tests/dicomDataset';

const RGB_TAGS = {
  [Tags.SamplesPerPixel]: '3',
  [Tags.PhotometricInterpretation]: 'RGB',
};

/** Decodes a `pixelSlice` source to RGB of its value, plus 10 and plus 20. */
const rgbDecoder: WholeInstanceDecode = ({ bytes }) => {
  const { value, size } = slicePixels(bytes);
  const data = Uint16Array.from(
    { length: PIXELS_PER_SLICE * 3 },
    (_, index) => value + 10 * (index % 3)
  );
  return { data, size, components: 3 };
};

describe('allocateVolume', () => {
  it('allocates an empty buffer placed by the planned stack', () => {
    const members = [7, 5, 6].map((z) => pixelSlice(z));

    const volume = allocated(members);

    expect(volume.members).toEqual([members[1], members[2], members[0]]);
    expect(volume.dimensions).toEqual([4, 4, 3]);
    expect(volume.components).toBe(1);
    expect(volume.origin).toEqual([0, 0, 5]);
    expect(volume.spacing).toEqual([0.5, 0.5, 1]);
    expect(volume.direction).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(volume.data).toBeInstanceOf(Uint16Array);
    expect(volume.data).toHaveLength(48);
    expect([...volume.loaded]).toEqual([0, 0, 0]);
    expect(Object.isFrozen(volume)).toBe(true);
  });

  it.each([
    [{ '0028|0103': '1' }, Int16Array],
    [{ '0028|1053': '0.5' }, Float32Array],
    [{ '0028|0101': '8' }, Uint8Array],
  ])('chooses the buffer type for pixel tags %j', (tags, type) => {
    const volume = allocated([
      pixelSlice(0, { tags }),
      pixelSlice(1, { tags }),
    ]);
    expect(volume.data).toBeInstanceOf(type);
  });

  it.each(['0', '-3', '2.5'])(
    'allocates one slice for an instance declaring %s frames',
    (frames) => {
      const volume = allocated([
        pixelSlice(0, { tags: { '0028|0008': frames } }),
      ]);
      expect(volume.dimensions).toEqual([4, 4, 1]);
      expect(volume.data).toHaveLength(16);
    }
  );

  it('allocates a lone single frame whose Pixel Data runs short, leaving decode to fail', async () => {
    const instance = await readHeader(nativePixelDicom({ heldRows: 2 }));

    const volume = allocateVolume(plannedUpdate([instance]));

    expect(volume.dimensions).toEqual([3, 5, 1]);
  });

  it('names the size of a volume too large to allocate', async () => {
    // A frame count no buffer holds, over Pixel Data that holds none.
    const instance = await readHeader(
      nativePixelDicom({
        rows: 65535,
        columns: 65535,
        heldRows: 0,
        extra: [{ tag: 0x00280008, vr: 'IS', value: '3000000' }],
      })
    );

    expect(() => allocateVolume(plannedUpdate([instance]))).toThrow(
      'A volume of 65535x65535x3000000 (25769017401000000 bytes) could not be allocated'
    );
  });

  it('allocates a lone chroma subsampled instance, whose frames hold two bytes per pixel', async () => {
    const instance = await readHeader(
      nativePixelDicom({
        rows: 4,
        columns: 4,
        samplesPerPixel: 3,
        photometric: 'YBR_FULL_422',
        bitsAllocated: 8,
        bitsStored: 8,
        highBit: 7,
        words: new Array(32).fill(128),
      })
    );

    const volume = allocateVolume(plannedUpdate([instance]));

    expect(volume.dimensions).toEqual([4, 4, 1]);
    expect(volume.components).toBe(3);
  });

  it('keeps the decoded slices of an instance whose copy was supplied again', () => {
    const previous = allocated([pixelSlice(0), pixelSlice(1)]);
    previous.data.fill(7, 0, PIXELS_PER_SLICE);
    previous.loaded[0] = 1;

    const volume = allocated([pixelSlice(0), pixelSlice(1)], previous);

    expect(sliceValues(volume)).toEqual([7, undefined]);
  });

  it('keeps the decoded frames of a partly loaded multi-frame instance whose copy was supplied again', async () => {
    const instance = await readHeader(
      nativePixelDicom({ rows: 1, columns: 1, frames: 5 })
    );
    const previous = allocateVolume(plannedUpdate([instance]));
    [1, 2, 4].forEach((slice) => {
      previous.data[slice] = 10 + slice;
      previous.loaded[slice] = 1;
    });

    const volume = allocateVolume(plannedUpdate([instance]), previous);

    expect([...volume.loaded]).toEqual([0, 1, 1, 0, 1]);
    expect([...volume.data]).toEqual([0, 11, 12, 0, 14]);
  });

  it('keeps the buffer of a volume whose members arrive again in their slots', () => {
    const previous = allocated([pixelSlice(0), pixelSlice(1)]);

    const volume = allocated([pixelSlice(0), pixelSlice(1)], previous);

    expect(volume.data).toBe(previous.data);
    expect(volume.loaded).toBe(previous.loaded);
  });

  it.each([
    { change: 'grows by a slice', planned: [1, 2, 3], range: [[1, 3]] },
    { change: 'is supplied again', planned: [1, 3], range: [[1, 3]] },
    { change: 'loses a slice', planned: [3], range: [[3, 3]] },
    {
      change: 'of RGB slices grows',
      planned: [1, 2, 3],
      tags: RGB_TAGS,
      decode: rgbDecoder,
      range: [
        [1, 3],
        [11, 13],
        [21, 23],
      ],
    },
  ])(
    'ranges a volume that $change by the ranges its kept slices loaded with',
    async ({ planned, tags = {}, decode = valueDecoder(), range }) => {
      const slices = (values: number[]) =>
        values.map((z) => pixelSlice(z, { tags }));
      const previous = allocated(slices([1, 3]));
      await loadAll(previous, decode);

      const volume = allocated(slices(planned), previous);
      // The kept samples are not read again.
      volume.data.fill(9);

      expect(loadedRange(volume)).toEqual(range);
    }
  );

  it('allocates a new buffer for a copy whose codestream plans a wider type', () => {
    const tags = { '0028|0100': '16', '0028|0101': '8' };
    const previous = allocated([pixelSlice(0, { tags })]);
    const jpeg2000 = {
      ...pixelSlice(0, { tags }),
      transferSyntaxUid: '1.2.840.10008.1.2.4.90',
    };

    const volume = allocated([jpeg2000], previous);

    expect(previous.data).toBeInstanceOf(Uint8Array);
    expect(volume.data).toBeInstanceOf(Uint16Array);
  });

  it('keeps an irregular stack in order', () => {
    const members = [3, 0, 1].map((z) => pixelSlice(z));
    const volume = allocated(members);

    expect(volume.dimensions[2]).toBe(3);
    expect(volume.members).toEqual([members[1], members[2], members[0]]);
  });

  it('takes the planned slice spacing as given', () => {
    const update = plannedUpdate([pixelSlice(1), pixelSlice(19)]);
    const reconstruction = {
      ...update.collection.reconstruction,
      sliceSpacing: 9,
    };

    const volume = allocateVolume({
      ...update,
      collection: { ...update.collection, reconstruction },
    });

    expect(volume).toMatchObject({
      dimensions: [4, 4, 2],
      spacing: [0.5, 0.5, 9],
    });
  });

  it.each([
    {
      name: 'applies a calibrated region as display spacing',
      regions: [{ deltaX: '0.01', deltaY: '0.02', unitsX: '3', unitsY: '3' }],
      spacing: [0.1, 0.2],
      warnings: [],
    },
    {
      name: 'takes the magnitude of a negative delta',
      regions: [{ deltaX: '-0.05', deltaY: '0.125', unitsX: '3', unitsY: '3' }],
      spacing: [0.5, 1.25],
      warnings: [],
    },
    {
      name: 'keeps the pixel spacing and warns for a zero delta',
      regions: [{ deltaX: '0', deltaY: '0.02', unitsX: '3', unitsY: '3' }],
      spacing: [0.5, 0.5],
      warnings: ['Invalid ultrasound calibration'],
    },
    {
      name: 'keeps the pixel spacing when one axis is not a distance',
      regions: [{ deltaX: '0.01', deltaY: '0.02', unitsX: '3', unitsY: '4' }],
      spacing: [0.5, 0.5],
      warnings: [],
    },
    {
      name: 'uses the first region whose axes are distances',
      regions: [
        { deltaX: '10', deltaY: '10', unitsX: '1', unitsY: '3' },
        { deltaX: '0.01', deltaY: '0.02', unitsX: '3', unitsY: '3' },
      ],
      spacing: [0.1, 0.2],
      warnings: [],
    },
  ])('$name among the ultrasound regions', ({ regions, spacing, warnings }) => {
    const ultrasound = pixelSlice(0, { modality: 'US' });
    ultrasound.dataset.elements.push(ultrasoundRegionSequence(regions));

    const volume = allocated([ultrasound]);

    expect(volume.spacing[0]).toBeCloseTo(spacing[0]);
    expect(volume.spacing[1]).toBeCloseTo(spacing[1]);
    expect(volume.warnings.map(([title]) => title)).toEqual(warnings);
  });
});
