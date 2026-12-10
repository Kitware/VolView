import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';
import { describe, it, expect } from 'vitest';
import {
  readGeometryFacts,
  sliceNormalOf,
} from '../../collections/instanceFacts';
import { reconstructVolume } from '../../collections/reconstructVolume';
import { Tags } from '../../metadata/dicomTags';
import { getDatasetTag } from '../../metadata/datasetAccess';
import {
  planVolumeAllocation,
  volumeLayout,
  type VolumeSource,
} from '../volumeLayout';
import { plannedUpdate } from '@/tests/dicomVolumeFixtures';
import {
  modalityLutElement,
  paletteElements,
  pixelInstance,
  wordBytes,
} from '../../pixels/__tests__/pixelFixture';
import type { NativePixelOptions } from '@/tests/nativePixelDicom';

function volumeSource(overrides: Record<string, string> = {}) {
  const metadata = {
    [Tags.SOPInstanceUID]: '1.2.3',
    [Tags.ImagePositionPatient]: '0\\0\\0',
    [Tags.ImageOrientationPatient]: '1\\0\\0\\0\\1\\0',
    [Tags.Rows]: '3',
    [Tags.Columns]: '4',
    [Tags.BitsStored]: '16',
    [Tags.PixelRepresentation]: '0',
    [Tags.SamplesPerPixel]: '1',
    ...overrides,
  };
  return { dataset: datasetFromTags(Object.entries(metadata)) };
}

function positionedSource(z: number, overrides: Record<string, string> = {}) {
  return volumeSource({
    [Tags.ImagePositionPatient]: `0\\0\\${z}`,
    ...overrides,
  });
}

const AXIAL = [1, 0, 0, 0, 1, 0];

/** Plans the members' stack as the collection planner would, then lays it out. */
function layoutOf(sources: VolumeSource[], orientation: number[] | undefined) {
  const reconstruction = reconstructVolume(
    sources.map((item) => readGeometryFacts(item.dataset)),
    sliceNormalOf(orientation)
  );
  return volumeLayout(sources, orientation, reconstruction);
}

const dimensionsOf = ({
  columns,
  rows,
  slices,
}: ReturnType<typeof layoutOf>) => [columns, rows, slices];

describe('volumeLayout', () => {
  it.each([
    ['0.0104\\0', [1, 0.0104, 1], [false, true]],
    ['0.0104\\NaN', [1, 0.0104, 1], [false, true]],
    ['0\\0.046875', [0.046875, 1, 1], [true, false]],
    ['NaN\\0.046875', [0.046875, 1, 1], [true, false]],
    ['0x10\\0.046875', [0.046875, 1, 1], [true, false]],
    ['0.0104\\Infinity', [1, 0.0104, 1], [false, true]],
    ['0\\0', [1, 1, 1], [false, false]],
    ['0.5', [0.5, 0.5, 1], [false, false]],
    ['0.5\\0.7\\0.9', [0.7, 0.5, 1], [true, true]],
  ])(
    'preserves valid axes independently for PixelSpacing %s',
    (value, expected, declared) => {
      const layout = layoutOf(
        [volumeSource({ [Tags.PixelSpacing]: value })],
        AXIAL
      );
      expect(layout.spacing).toEqual(expected);
      expect(layout.spacingDeclared.slice(0, 2)).toEqual(declared);
    }
  );

  it('allocates for the modality range of every member', () => {
    const layout = layoutOf(
      [
        positionedSource(0),
        positionedSource(1, {
          [Tags.BitsStored]: '16',
          [Tags.PixelRepresentation]: '0',
          [Tags.RescaleSlope]: '112067.85375182',
          [Tags.RescaleIntercept]: '0',
        }),
      ],
      AXIAL
    );
    expect(layout.bufferType).toBe(Float32Array);
    expect(dimensionsOf(layout)).toEqual([4, 3, 2]);
  });

  it.each([
    [
      'grayscale at the codestream depth Bits Allocated bounds',
      {},
      Uint16Array,
    ],
    [
      'palette color at the depth of its entries',
      {
        [Tags.PhotometricInterpretation]: 'PALETTE COLOR',
        [Tags.RedPaletteColorLUTDescriptor]: '256\\0\\8',
      },
      Uint8Array,
    ],
  ])(
    'allocates JPEG 2000 understating 8 of 16 bits stored, %s',
    (_name, tags, Buffer) => {
      const source = volumeSource({
        [Tags.BitsAllocated]: '16',
        [Tags.BitsStored]: '8',
        ...tags,
      });
      const layout = layoutOf(
        [{ ...source, transferSyntaxUid: '1.2.840.10008.1.2.4.90' }],
        AXIAL
      );

      expect(layout.bufferType).toBe(Buffer);
    }
  );

  it('matches ITK spacing order for single-slice images with SpacingBetweenSlices', () => {
    const layout = layoutOf(
      [
        volumeSource({
          [Tags.PixelSpacing]: '2.5\\0.75',
          [Tags.SpacingBetweenSlices]: '7.25',
        }),
      ],
      AXIAL
    );

    expect(layout.spacing).toEqual([0.75, 2.5, 7.25]);
  });

  it('uses declared inter-frame spacing for a multi-frame volume', () => {
    const layout = layoutOf(
      [
        volumeSource({
          [Tags.NumberOfFrames]: '32',
          [Tags.PixelSpacing]: '0.0104\\0.046875',
          [Tags.SpacingBetweenSlices]: '0.1875',
        }),
      ],
      AXIAL
    );
    expect(dimensionsOf(layout)).toEqual([4, 3, 32]);
    expect(layout.spacing).toEqual([0.046875, 0.0104, 0.1875]);
  });

  it('takes the multi-slice Z spacing from positions over a declared SpacingBetweenSlices', () => {
    const layout = layoutOf(
      [
        positionedSource(0, {
          [Tags.PixelSpacing]: '2.5\\0.75',
          [Tags.SpacingBetweenSlices]: '19',
        }),
        positionedSource(9),
        positionedSource(18),
      ],
      AXIAL
    );

    expect(layout.spacing).toEqual([0.75, 2.5, 9]);
  });

  it('orients the image along the validated slice normal', () => {
    const layout = layoutOf(
      [volumeSource({ [Tags.ImageOrientationPatient]: '0\\1\\0\\0\\0\\-1' })],
      [0, 1, 0, 0, 0, -1]
    );

    expect(layout.direction).toEqual([0, 1, 0, 0, 0, -1, -1, 0, 0]);
  });

  it('gives no direction for an orientation that spans no plane', () => {
    const layout = layoutOf(
      [volumeSource({ [Tags.ImageOrientationPatient]: '1\\0\\0\\1\\0\\0' })],
      undefined
    );

    expect(layout.direction).toBeUndefined();
  });

  it('leaves the Z spacing alone when no position can be read', () => {
    const layout = layoutOf(
      [
        volumeSource({ [Tags.ImagePositionPatient]: '' }),
        volumeSource({ [Tags.ImagePositionPatient]: '' }),
      ],
      AXIAL
    );

    expect(layout.spacing[2]).toBe(1);
  });

  it('takes the declared SpacingBetweenSlices when no position can be read', () => {
    const layout = layoutOf(
      [
        volumeSource({
          [Tags.ImagePositionPatient]: '',
          [Tags.SpacingBetweenSlices]: '2.5',
        }),
        volumeSource({ [Tags.ImagePositionPatient]: '' }),
      ],
      AXIAL
    );

    expect(layout.spacing[2]).toBe(2.5);
  });

  it('falls back to SliceThickness when nothing else spaces the frames', () => {
    const layout = layoutOf(
      [
        volumeSource({
          [Tags.NumberOfFrames]: '32',
          [Tags.ImagePositionPatient]: '',
          [Tags.SliceThickness]: '0.25',
        }),
      ],
      AXIAL
    );

    expect(layout.spacing[2]).toBe(0.25);
    expect(layout.spacingDeclared[2]).toBe(false);
  });

  it('prefers SpacingBetweenSlices over SliceThickness', () => {
    const layout = layoutOf(
      [
        volumeSource({
          [Tags.NumberOfFrames]: '32',
          [Tags.ImagePositionPatient]: '',
          [Tags.SpacingBetweenSlices]: '0.5',
          [Tags.SliceThickness]: '0.25',
        }),
      ],
      AXIAL
    );

    expect(layout.spacing[2]).toBe(0.5);
    expect(layout.spacingDeclared[2]).toBe(true);
  });
});

/** Registers the headers as one import and plans the volume they fill. */
function planned(headers: Array<Record<string, string>>) {
  const { collection, members } = plannedUpdate(
    headers.map((overrides) => instanceFor(volumeSource(overrides).dataset))
  );
  return {
    members,
    reconstruction: collection.reconstruction,
    ...planVolumeAllocation(
      members,
      collection.orientation,
      collection.reconstruction
    ),
  };
}

const sopUidsOf = (members: readonly VolumeSource[]) =>
  members.map(({ dataset }) => getDatasetTag(dataset, Tags.SOPInstanceUID));

describe('planVolumeAllocation', () => {
  it('loads a skewed oblique stack in position order along its normal, with a warning', () => {
    // The unit row and the unit cross product of the cosines as printed.
    const row = [0.94038, 0.34014, 0];
    const normal = [-0.31714, 0.87679, 0.36147];
    const { members, reconstruction, layout, warnings } = planned(
      [0, 1, 2].map((index) => ({
        [Tags.SOPInstanceUID]: `1.2.3.${index + 1}`,
        [Tags.ImageOrientationPatient]: '0.94\\0.34\\0\\-0.12\\0.34\\-0.93',
        [Tags.ImagePositionPatient]: normal
          .map((value) => value * 5 * index)
          .join('\\'),
        [Tags.InstanceNumber]: String(3 - index),
      }))
    );

    expect(reconstruction.kind).toBe('regular');
    expect(reconstruction.sliceSpacing).toBeCloseTo(5, 4);
    expect(sopUidsOf(members)).toEqual(['1.2.3.1', '1.2.3.2', '1.2.3.3']);
    const direction = layout.direction!;
    [...direction.slice(0, 3), ...direction.slice(6)].forEach((cosine, index) =>
      expect(cosine).toBeCloseTo([...row, ...normal][index], 4)
    );
    expect(warnings).toEqual([
      [
        'Skewed slice orientation',
        expect.stringContaining('0.16 degrees off square'),
      ],
    ]);
  });

  it('warns about a skewed slice that follows square ones', () => {
    const { warnings } = planned(
      ['1\\0\\0\\0\\1\\0', '1\\0\\0\\0.05\\1\\0'].map((orientation, index) => ({
        [Tags.SOPInstanceUID]: `1.2.3.${index + 1}`,
        [Tags.ImageOrientationPatient]: orientation,
        [Tags.ImagePositionPatient]: `0\\0\\${index}`,
      }))
    );

    expect(warnings).toEqual([
      [
        'Skewed slice orientation',
        expect.stringContaining('2.9 degrees off square'),
      ],
    ]);
  });

  // Two files whose slices carry no Image Position (Patient).
  const positionless = (declared: Record<string, string>) =>
    planned(
      [1, 2].map((number) => ({
        [Tags.SOPInstanceUID]: `1.2.3.${number}`,
        // Oriented but unpositioned: with neither, each image stands alone.
        [Tags.ImageOrientationPatient]: '1\\0\\0\\0\\1\\0',
        [Tags.ImagePositionPatient]: '',
        [Tags.InstanceNumber]: String(number),
        ...declared,
      }))
    );

  it.each([
    ['their Slice Thickness', { [Tags.SliceThickness]: '5' }, 5],
    ['1', {}, 1],
  ])(
    'spaces a positionless stack by %s, with a warning',
    (_case, declared, spacing) => {
      const { layout, warnings } = positionless(declared);

      expect(layout.spacing[2]).toBe(spacing);
      expect(warnings).toEqual([
        [
          'Slice spacing assumed',
          expect.stringContaining(`${spacing} mm apart`),
        ],
      ]);
    }
  );

  it('spaces a positionless stack by its declared Spacing Between Slices without a warning', () => {
    const { layout, warnings } = positionless({
      [Tags.SpacingBetweenSlices]: '2.5',
      [Tags.SliceThickness]: '5',
    });

    expect(layout.spacing[2]).toBe(2.5);
    expect(warnings).toEqual([]);
  });

  it('keeps the frames of one instance spaced by its Slice Thickness quiet', () => {
    const { layout, warnings } = planned([
      {
        [Tags.NumberOfFrames]: '32',
        [Tags.ImagePositionPatient]: '',
        [Tags.SliceThickness]: '0.25',
      },
    ]);

    expect(layout.spacing[2]).toBe(0.25);
    expect(warnings).toEqual([]);
  });
});

describe('planVolumeAllocation lookup table warnings', () => {
  /** Plans a stack of synthesized instances, one per option set. */
  const plannedFiles = async (options: NativePixelOptions[]) => {
    const instances = await Promise.all(
      options.map(async (option, index) => {
        const { instance } = await pixelInstance({
          instance: index + 1,
          position: [0, 0, index],
          ...option,
        });
        return instance;
      })
    );
    const { collection, members } = plannedUpdate(instances);
    return planVolumeAllocation(
      members,
      collection.orientation,
      collection.reconstruction
    );
  };

  const TABLE = wordBytes([1000, 2000, 3000]);

  it('warns once of the first member whose Modality LUT needs it', async () => {
    const { warnings } = await plannedFiles([
      { extra: [modalityLutElement([3, 0, 16], TABLE)] },
      { extra: [modalityLutElement([3], TABLE)] },
      { extra: [modalityLutElement([2, 0, 16], TABLE)] },
    ]);

    expect(warnings).toEqual([
      ['Modality LUT not applied', expect.stringContaining('first mapped')],
    ]);
  });

  it('says nothing of a Modality LUT its color pixels do not use', async () => {
    const { warnings } = await plannedFiles([
      {
        samplesPerPixel: 3,
        bitsAllocated: 8,
        extra: [modalityLutElement([3], TABLE)],
      },
    ]);

    expect(warnings).toEqual([]);
  });

  it('names a palette table whose length differs from its descriptor', async () => {
    const { warnings, layout } = await plannedFiles([
      {
        bitsAllocated: 8,
        photometric: 'PALETTE COLOR',
        extra: paletteElements(
          [2, 0, 16],
          [TABLE, wordBytes([1, 2]), wordBytes([1, 2])]
        ),
      },
    ]);

    expect(layout.samplesPerPixel).toBe(3);
    expect(warnings).toEqual([
      [
        'Lookup table length mismatch',
        expect.stringContaining('The Red Palette Color LUT holds 3 entries'),
      ],
    ]);
  });

  it('names the values a big endian palette descriptor lacks', async () => {
    const { warnings } = await plannedFiles([
      {
        transferSyntaxUid: '1.2.840.10008.1.2.2',
        bitsAllocated: 8,
        photometric: 'PALETTE COLOR',
        extra: paletteElements(
          [3, 0],
          [0, 1, 2].map(() => TABLE)
        ),
      },
    ]);

    expect(warnings).toEqual([
      [
        'Incomplete lookup table descriptor',
        expect.stringContaining('lacks a usable bit depth'),
      ],
    ]);
  });
});
