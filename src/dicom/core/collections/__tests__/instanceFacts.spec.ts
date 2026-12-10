import { datasetFromTags } from '@/tests/dicomDataset';
import { buildSlice } from '@/tests/specs/dicomElementFixtures';
import { describe, expect, it } from 'vitest';
import { readDicomDataset } from '../../metadata/readDataset';
import { Tags } from '../../metadata/dicomTags';
import {
  readInstanceFacts,
  seriesKeyOf as structuredSeriesKeyOf,
} from '../instanceFacts';

// Fixture values are written as a file holds them, padding included, and
// datasetFromTags strips the padding as the parser does.
const metadata = (overrides: Record<string, string> = {}) => {
  const entries: Array<[string, string]> = [
    [Tags.SOPInstanceUID, '1.2.3.4'],
    [Tags.SeriesInstanceUID, '1.2.3'],
    [Tags.StudyInstanceUID, '1.2'],
    [Tags.PatientID, 'patient-1'],
    [Tags.SeriesNumber, '1 '],
    [Tags.SliceThickness, '1 '],
    [Tags.SeriesDate, '20240101'],
    [Tags.Rows, '4'],
    [Tags.Columns, '6'],
    [Tags.SamplesPerPixel, '1'],
    [Tags.ImageOrientationPatient, '1\\0\\0\\0\\1\\0 '],
    [Tags.ImagePositionPatient, '10\\20\\30 '],
    [Tags.PixelSpacing, '0.5\\0.75'],
    [Tags.InstanceNumber, '5 '],
  ];
  Object.entries(overrides).forEach(([tag, value]) => {
    const existing = entries.find((entry) => entry[0] === tag);
    if (existing) existing[1] = value;
    else entries.push([tag, value]);
  });
  return entries;
};

const without = (tag: string) => metadata().filter((entry) => entry[0] !== tag);

const paletteMetadata = metadata({
  [Tags.PhotometricInterpretation]: 'PALETTE COLOR',
  [Tags.RedPaletteColorLUTDescriptor]: '256\\0\\8',
});

describe('instance facts', () => {
  it('reads every fact the planner compares', () => {
    expect(factsOf(metadata())).toEqual({
      sopInstanceUid: '1.2.3.4',
      seriesNumber: '1',
      sliceThickness: '1',
      seriesDate: '20240101',
      rows: '4',
      columns: '6',
      samplesPerPixel: '1',
      numberOfFrames: '1',
      orientation: [1, 0, 0, 0, 1, 0],
      position: [10, 20, 30],
      projectedPosition: 30,
      pixelSpacing: [0.5, 0.75],
      instanceNumber: 5,
    });
  });

  it('reads the SOP Class UID, which two copies of one instance must share', () => {
    expect(
      factsOf(metadata({ [Tags.SOPClassUID]: '1.2.840.10008.5.1.4.1.1.3.1' }))
        .sopClassUid
    ).toBe('1.2.840.10008.5.1.4.1.1.3.1');
  });

  it('reads an instance with no tags at all as unknown but for its counts', () => {
    expect(factsOf([])).toEqual({ numberOfFrames: '1', samplesPerPixel: '1' });
  });

  // Decoding and allocation take these as one sample, so planning does too.
  it.each([
    ['a missing Samples per Pixel', without(Tags.SamplesPerPixel), '1'],
    [
      'a blank Samples per Pixel',
      metadata({ [Tags.SamplesPerPixel]: ' ' }),
      '1',
    ],
    [
      'an unreadable Samples per Pixel',
      metadata({ [Tags.SamplesPerPixel]: 'x' }),
      '1',
    ],
    ['palette color', paletteMetadata, '3'],
  ])('reads the samples %s decodes to', (_name, entries, samples) => {
    expect(factsOf(entries).samplesPerPixel).toBe(samples);
  });

  it.each([
    ['SequenceName', Tags.SequenceName, 'sequenceName'],
    ['Rows', Tags.Rows, 'rows'],
  ] as const)(
    'reads a zero length %s as absent, not as an empty string',
    (_name, tag, fact) => {
      expect(factsOf(metadata({ [tag]: '' }))[fact]).toBeUndefined();
      expect(factsOf(metadata({ [tag]: '  ' }))[fact]).toBeUndefined();
    }
  );

  it('normalizes a numeric spelling so 04 and 4.0 are one value', () => {
    const readFact = (value: string) =>
      factsOf(metadata({ [Tags.SliceThickness]: value })).sliceThickness;
    expect(readFact('4')).toBe('4');
    expect(readFact('04')).toBe('4');
    expect(readFact('4.0')).toBe('4');
    expect(readFact(' 4 ')).toBe('4');
    expect(readFact('1.50')).toBe('1.5');
  });

  // A study date's leading zeros are part of the value, so it stays text.
  it('keeps a series date as text rather than as a number', () => {
    expect(
      factsOf(metadata({ [Tags.SeriesDate]: '00240101 ' })).seriesDate
    ).toBe('00240101');
  });

  it('keeps a sequence name as text', () => {
    expect(
      factsOf(metadata({ [Tags.SequenceName]: '007 ' })).sequenceName
    ).toBe('007');
  });

  // The writer pads the odd length UID with a NUL, as UI requires.
  it.each([
    ['a NUL', '1.2.3.4'],
    ['a space', '1.2.3.4 '],
  ])(
    'reads an identifier its file padded with %s without the pad',
    (_, uid) => {
      const dataset = readDicomDataset(buildSlice({ sopUid: uid }));
      expect(readInstanceFacts(dataset).sopInstanceUid).toBe('1.2.3.4');
    }
  );

  const orientation = (value: string) =>
    metadata({ [Tags.ImageOrientationPatient]: value });
  const position = (value: string) =>
    metadata({ [Tags.ImagePositionPatient]: value });

  it.each([
    ['a missing tag', without(Tags.ImageOrientationPatient)],
    ['too few cosines', orientation('1\\0\\0')],
    ['a non numeric cosine', orientation('1\\0\\0\\0\\x\\0')],
    ['an all zero basis', orientation('0\\0\\0\\0\\0\\0')],
    ['a zero length row', orientation('0\\0\\0\\0\\1\\0')],
    ['a row and column on the same axis', orientation('1\\0\\0\\1\\0\\0')],
    ['a row and column on opposite axes', orientation('0\\1\\0\\0\\-2\\0')],
    ['a blank cosine', orientation('1\\0\\0\\0\\\\0')],
  ])('reads an orientation with %s as unknown', (_case, entries) => {
    const facts = factsOf(entries);
    expect(facts.orientation).toBeUndefined();
    expect(facts.projectedPosition).toBeUndefined();
  });

  // A blank or malformed component is unknown, never read as a zero.
  it.each([
    ['a missing tag', without(Tags.ImagePositionPatient)],
    ['too few coordinates', position('1\\2')],
    ['a non numeric coordinate', position('1\\2\\z')],
    ['a blank component', position('1\\\\3')],
    ['a trailing blank component', position('1\\2\\')],
    ['a whitespace component', position('1\\ \\3')],
    ['a hexadecimal component', position('0x10\\2\\3')],
  ])('reads a position with %s as unknown', (_case, entries) => {
    const facts = factsOf(entries);
    expect(facts.position).toBeUndefined();
    expect(facts.projectedPosition).toBeUndefined();
  });

  it.each([
    ['45 degrees apart', [1, 0, 0, 0.7071, 0.7071, 0]],
    ['printed to two decimals', [0.94, 0.34, 0, -0.12, 0.34, -0.93]],
  ])(
    'squares a row and column %s to the row, keeping their normal',
    (_case, cosines) => {
      const facts = factsOf(
        metadata({ [Tags.ImageOrientationPatient]: cosines.join('\\') })
      );
      const unit = (axis: number[]) =>
        axis.map((value) => value / Math.hypot(...axis));
      const [row, column] = [cosines.slice(0, 3), cosines.slice(3)];
      const normal = unit([
        row[1] * column[2] - row[2] * column[1],
        row[2] * column[0] - row[0] * column[2],
        row[0] * column[1] - row[1] * column[0],
      ]);
      const [squaredRow, squaredColumn] = [
        facts.orientation!.slice(0, 3),
        facts.orientation!.slice(3),
      ];

      unit(row).forEach((cosine, index) =>
        expect(squaredRow[index]).toBeCloseTo(cosine, 12)
      );
      expect(Math.hypot(...squaredColumn)).toBeCloseTo(1, 12);
      expect(
        squaredColumn.reduce(
          (sum, cosine, index) => sum + cosine * squaredRow[index],
          0
        )
      ).toBeCloseTo(0, 12);
      expect(facts.projectedPosition).toBeCloseTo(
        normal[0] * 10 + normal[1] * 20 + normal[2] * 30,
        10
      );
    }
  );

  // A DS value carries a printed decimal, so exact unit length is not on offer.
  it('normalizes cosines that are within the tolerance of unit length', () => {
    const facts = factsOf(
      metadata({
        [Tags.ImageOrientationPatient]: '0.99998\\0\\0\\0\\1.00002\\0',
      })
    );

    expect(facts.orientation).not.toBeUndefined();
    expect(facts.orientation![0]).toBeCloseTo(1, 12);
    expect(facts.orientation![4]).toBeCloseTo(1, 12);
    expect(facts.projectedPosition).toBeCloseTo(30, 12);
  });

  // GDCM rescales whatever cosines it is given, so a basis printed to three
  // decimals or written at the wrong length loads as the scanner meant it
  // rather than landing in the unreadable bucket.
  it.each([
    [
      'an oblique printed to three decimals',
      '0.707\\0.707\\0\\-0.707\\0.707\\0',
      [0.7071, 0.7071, 0, -0.7071, 0.7071, 0],
    ],
    [
      'a row written at twice unit length',
      '2\\0\\0\\0\\1\\0',
      [1, 0, 0, 0, 1, 0],
    ],
  ])('rescales %s to unit axes', (_case, value, expected) => {
    const facts = factsOf(metadata({ [Tags.ImageOrientationPatient]: value }));

    expect(facts.orientation).not.toBeUndefined();
    facts.orientation!.forEach((cosine, index) =>
      expect(cosine).toBeCloseTo(expected[index], 3)
    );
    expect(facts.projectedPosition).toBeCloseTo(30, 10);
  });

  it('accepts cosines a printed digit away from square', () => {
    const facts = factsOf(
      metadata({
        [Tags.ImageOrientationPatient]: '0.7071\\0.7071\\0\\-0.7072\\0.7070\\0',
      })
    );

    expect(facts.orientation).not.toBeUndefined();
    expect(facts.projectedPosition).toBeCloseTo(30, 3);
  });

  // Loaded grids are checked against the declared unit axes.
  it('keeps a column within the tolerance of square as declared', () => {
    const column = [-0.4999, 0.866, 0];
    const facts = factsOf(
      metadata({
        [Tags.ImageOrientationPatient]: `0.866\\0.5\\0\\${column.join('\\')}`,
      })
    );

    const length = Math.hypot(...column);
    facts
      .orientation!.slice(3)
      .forEach((cosine, index) =>
        expect(cosine).toBeCloseTo(column[index] / length, 12)
      );
  });

  it('projects the position onto the slice normal, not onto z', () => {
    // Rows run along +y and columns along +z, so the normal is +x.
    const facts = factsOf(
      metadata({ [Tags.ImageOrientationPatient]: '0\\1\\0\\0\\0\\1' })
    );
    expect(facts.projectedPosition).toBeCloseTo(10, 10);
  });

  it('projects onto the normal with the cosines in row then column order', () => {
    // Swapping the two rows of the case above flips the normal to -x.
    const facts = factsOf(
      metadata({ [Tags.ImageOrientationPatient]: '0\\0\\1\\0\\1\\0' })
    );
    expect(facts.projectedPosition).toBeCloseTo(-10, 10);
  });

  it.each([
    ['a missing tag', without(Tags.PixelSpacing)],
    ['a single value', metadata({ [Tags.PixelSpacing]: '0.5' })],
    ['a non numeric value', metadata({ [Tags.PixelSpacing]: '0.5\\bad' })],
    ['a zero value', metadata({ [Tags.PixelSpacing]: '0\\0.5' })],
    ['a negative value', metadata({ [Tags.PixelSpacing]: '-1\\0.5' })],
    ['a blank value', metadata({ [Tags.PixelSpacing]: '\\0.5' })],
    ['a hexadecimal value', metadata({ [Tags.PixelSpacing]: '0x1\\0.5' })],
  ])('reads a pixel spacing with %s as unknown', (_case, entries) => {
    expect(factsOf(entries).pixelSpacing).toBeUndefined();
  });

  it.each([
    ['5 ', 5],
    ['+5', 5],
    ['-3', -3],
  ])('reads the instance number %s as a number', (value, expected) => {
    expect(
      factsOf(metadata({ [Tags.InstanceNumber]: value })).instanceNumber
    ).toBe(expected);
  });

  it.each([
    ['a missing tag', without(Tags.InstanceNumber)],
    ['an empty value', metadata({ [Tags.InstanceNumber]: ' ' })],
    ['a non numeric value', metadata({ [Tags.InstanceNumber]: 'first' })],
  ])('reads an instance number with %s as unknown', (_case, entries) => {
    expect(factsOf(entries).instanceNumber).toBeUndefined();
  });
});

describe('seriesKeyOf', () => {
  it('leads with the series instance uid so a collection id carries it as a prefix', () => {
    expect(seriesKeyOf(metadata())).toBe('1.2.3|1.2');
    expect(seriesKeyOf(metadata({ [Tags.SeriesInstanceUID]: '1.2.3 ' }))).toBe(
      '1.2.3|1.2'
    );
  });

  it('separates two series that differ only in series instance uid', () => {
    expect(
      seriesKeyOf(metadata({ [Tags.SeriesInstanceUID]: '1.2.4' }))
    ).not.toBe(seriesKeyOf(metadata()));
  });

  it('never reuses a series key for an instance that has no series uid', () => {
    const anonymous = seriesKeyOf(metadata({ [Tags.SeriesInstanceUID]: '' }));
    expect(anonymous).not.toBe('');
    expect(anonymous).not.toBe(seriesKeyOf(metadata()));
  });

  it('falls back to the study and patient when the series uid is absent', () => {
    const key = (overrides: Record<string, string>) =>
      seriesKeyOf(metadata({ [Tags.SeriesInstanceUID]: '', ...overrides }));

    expect(key({})).toBe(key({}));
    expect(key({ [Tags.StudyInstanceUID]: '9.9' })).not.toBe(key({}));
    expect(key({ [Tags.PatientID]: 'patient-2' })).not.toBe(key({}));
  });

  // Concatenation alone would tie these two, since only the split moves.
  it('escapes the fallback parts so a moved separator changes the key', () => {
    const key = (study: string, patient: string) =>
      seriesKeyOf(
        metadata({
          [Tags.SeriesInstanceUID]: '',
          [Tags.StudyInstanceUID]: study,
          [Tags.PatientID]: patient,
        })
      );
    expect(key('a|b', 'c')).not.toBe(key('a', 'b|c'));
    expect(key('a:b', 'c')).not.toBe(key('a', 'b:c'));
  });
});

function factsOf(tags: Iterable<readonly [string, string]>) {
  return readInstanceFacts(datasetFromTags(tags));
}
function seriesKeyOf(tags: Iterable<readonly [string, string]>) {
  return structuredSeriesKeyOf(datasetFromTags(tags));
}

describe('single-frame and spacing normalization', () => {
  it.each([undefined, '', '  ', '0', '1', '01'])(
    'defaults NumberOfFrames %s to one',
    (frames) => {
      expect(
        factsOf(frames === undefined ? [] : [[Tags.NumberOfFrames, frames]])
          .numberOfFrames
      ).toBe('1');
    }
  );

  it.each(['0.5\\0.75\\2.5', '0.5\\0.75\\'])(
    'retains the first two PixelSpacing values in %s',
    (value) => {
      expect(
        factsOf(metadata({ [Tags.PixelSpacing]: value })).pixelSpacing
      ).toEqual([0.5, 0.75]);
    }
  );
});
