import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { imageFactory, recordWarnings, sliceFor } from './dicomImportFixtures';

const AXIAL = [1, 0, 0, 0, 1, 0];
const leaning = (theta: number) => [
  Math.cos(theta),
  0,
  Math.sin(theta),
  0,
  1,
  0,
];
const TILTED = leaning(0.0002);

// Slice 0 is the stray one, and is not the first its series walks.
const slice = (index: number, { stray = TILTED, pixelSpacing = '1\\1' } = {}) =>
  sliceFor({
    sop: index === 1 ? '1' : `2.${index}`,
    z: index * 5,
    orientation: (index === 0 ? stray : AXIAL).join('\\'),
    tags: { [Tags.BitsStored]: '8', [Tags.PixelSpacing]: pixelSpacing },
  });

const slices = (count: number, options?: Parameters<typeof slice>[1]) =>
  Array.from({ length: count }, (_, i) => slice(i, options));

describe('planned DICOM geometry in the image cache', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('builds on the axes most slices declare when the first spatial slice leans off them', () => {
    const { created, createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const result = useDICOMStore().importInstances(slices(121), {
      createImage,
      warn,
    });
    const [image] = created;

    expect(Object.keys(result.volumes)).toHaveLength(1);
    expect(warnings).toEqual([]);
    expect(image.getVtkImageData().getSpacing()).toEqual([1, 1, 5]);
    expect(image.getVtkImageData().getDirection()).toEqual([...AXIAL, 0, 0, 1]);
    expect(image.getVtkImageData().indexToWorld([0, 0, 120])[2]).toBe(600);
    image.dispose();
  });

  it('warns when a slice leans further off the volume axes than a sample can hide', () => {
    // Four samples 90mm apart: a 0.001 rad lean moves the far corner 0.36mm.
    const wide = { stray: leaning(0.001), pixelSpacing: '90\\90' };
    const { created, createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    useDICOMStore().importInstances(slices(5, wide), { createImage, warn });
    const [image] = created;

    expect(image.getVtkImageData().getDirection()).toEqual([...AXIAL, 0, 0, 1]);
    expect(warnings.map(([, details]) => details)).toEqual([
      expect.stringContaining('not parallel to one another'),
    ]);
    image.dispose();
  });
});
