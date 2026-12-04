import { describe, expect, it } from 'vitest';
import {
  encapsulatedPixelData,
  sequenceItem,
} from '@/tests/specs/syntheticDicom';
import { splitEncapsulatedFrames } from '../encapsulatedFrames';

const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];

/** A JPEG-framed codestream whose body is `body`. */
const jpeg = (...body: number[]) => Uint8Array.from([...SOI, ...body, ...EOI]);

const bytesOf = (frames: Uint8Array[]) => frames.map((frame) => [...frame]);

const DELIMITER = Uint8Array.from([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]);

const concat = (...parts: Uint8Array[]) =>
  Uint8Array.from(parts.flatMap((part) => [...part]));

/** A delimited value whose Basic Offset Table holds exactly `offsets`. */
const withTable = (offsets: number[], ...fragments: Uint8Array[]) =>
  concat(
    sequenceItem(new Uint8Array(Uint32Array.from(offsets).buffer)),
    ...fragments.map(sequenceItem),
    DELIMITER
  );

describe('splitEncapsulatedFrames', () => {
  it('takes frames where a populated offset table says they start', () => {
    const frames = [
      [jpeg(1)],
      [jpeg(2, 2).subarray(0, 3), jpeg(2, 2).subarray(3)],
    ];

    const split = splitEncapsulatedFrames(
      encapsulatedPixelData({ frames, offsetTable: true }),
      2
    );

    expect(bytesOf(split)).toEqual([[...jpeg(1)], [...jpeg(2, 2)]]);
  });

  it('takes one fragment per frame when the table is empty and the counts match', () => {
    const frames = [[jpeg(1)], [jpeg(2)], [jpeg(3)]];

    const split = splitEncapsulatedFrames(encapsulatedPixelData({ frames }), 3);

    expect(bytesOf(split)).toEqual(frames.map(([only]) => [...only]));
  });

  it('joins fragments up to each JPEG End Of Image when the table is empty', () => {
    const first = jpeg(1, 1, 1, 1);
    const second = jpeg(2, 2);
    const frames = [
      [first.subarray(0, 2), first.subarray(2, 4), first.subarray(4)],
      [second.subarray(0, 4), second.subarray(4)],
    ];

    const split = splitEncapsulatedFrames(encapsulatedPixelData({ frames }), 2);

    expect(bytesOf(split)).toEqual([[...first], [...second]]);
  });

  it.each([0, 0xff])(
    'ends a frame at an End Of Image followed by the pad byte %i',
    (pad) => {
      const padded = Uint8Array.from([...jpeg(1), pad]);
      const frames = [
        [padded.subarray(0, 2), padded.subarray(2)],
        [jpeg(2, 2).subarray(0, 2), jpeg(2, 2).subarray(2)],
      ];

      const split = splitEncapsulatedFrames(
        encapsulatedPixelData({ frames }),
        2
      );

      expect(bytesOf(split)).toEqual([[...padded], [...jpeg(2, 2)]]);
    }
  );

  it('joins every fragment of a single frame, whatever their last bytes', () => {
    const fragments = [Uint8Array.of(1, 0xff, 0xd9), Uint8Array.of(2, 2)];

    const split = splitEncapsulatedFrames(
      encapsulatedPixelData({ frames: [fragments] }),
      1
    );

    expect(bytesOf(split)).toEqual([[1, 0xff, 0xd9, 2, 2]]);
  });

  it('ignores a malformed offset table when each fragment is a frame', () => {
    const value = concat(
      sequenceItem(Uint8Array.from([0, 0])),
      sequenceItem(jpeg(1)),
      DELIMITER
    );

    expect(bytesOf(splitEncapsulatedFrames(value, 1))).toEqual([[...jpeg(1)]]);
  });

  it('reads a value that ends after its last item without a delimiter', () => {
    const value = concat(
      sequenceItem(new Uint8Array()),
      sequenceItem(jpeg(1)),
      sequenceItem(jpeg(2))
    );

    expect(bytesOf(splitEncapsulatedFrames(value, 2))).toEqual([
      [...jpeg(1)],
      [...jpeg(2)],
    ]);
  });

  it('stops at the sequence delimiter and ignores what follows', () => {
    const value = concat(
      encapsulatedPixelData({ frames: [[jpeg(1)], [jpeg(2)]] }),
      Uint8Array.from([0xfc, 0xff, 0xfc, 0xff, 4, 0, 0, 0, 9, 9, 9, 9])
    );

    expect(splitEncapsulatedFrames(value, 2)).toHaveLength(2);
  });

  it('keeps an odd item length as written', () => {
    const odd = jpeg(1, 2, 3).subarray(0, 6);
    const value = concat(
      sequenceItem(new Uint8Array()),
      sequenceItem(odd),
      sequenceItem(jpeg(2)),
      DELIMITER
    );

    expect(bytesOf(splitEncapsulatedFrames(value, 2))).toEqual([
      [...odd],
      [...jpeg(2)],
    ]);
  });

  it.each([
    [
      'an item cut short',
      encapsulatedPixelData({ frames: [[jpeg(1)], [jpeg(2)]] }).subarray(0, 20),
      /needs 5 bytes; 4 remain/,
    ],
    [
      'an item head cut short',
      encapsulatedPixelData({ frames: [[jpeg(1)], [jpeg(2)]] }).subarray(0, 12),
      /item head at byte 8 is cut short/,
    ],
    [
      'a tag that is not an item',
      concat(
        sequenceItem(new Uint8Array()),
        Uint8Array.from([0xe0, 0x7f, 0x10, 0, 2, 0, 0, 0, 1, 2])
      ),
      /expected an item at byte 8/,
    ],
    [
      'an item of undefined length',
      concat(
        sequenceItem(new Uint8Array()),
        Uint8Array.from([0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff])
      ),
      /undefined length/,
    ],
    [
      'an offset table whose length is not a multiple of four',
      concat(
        sequenceItem(Uint8Array.from([0, 0])),
        sequenceItem(jpeg(1)),
        DELIMITER
      ),
      /Basic Offset Table holds 2 bytes/,
    ],
    [
      'a table that skips the first fragment, with no End Of Image to go by',
      withTable([13, 26], jpeg(1), jpeg(2), jpeg(3)),
      /found 3 frames in 3 fragments; the header declares 2/,
    ],
    ['no offset table item', DELIMITER, /no Basic Offset Table/],
    [
      'no fragments',
      concat(sequenceItem(new Uint8Array()), DELIMITER),
      /no fragments/,
    ],
  ])('rejects %s', (_name, value, error) => {
    expect(() => splitEncapsulatedFrames(value, 2)).toThrow(error);
  });

  // Fragments of two frames, each cut in two.
  const FIRST = jpeg(1, 1);
  const SECOND = jpeg(2, 2);
  const HALVES = [
    FIRST.subarray(0, 2),
    FIRST.subarray(2),
    SECOND.subarray(0, 2),
    SECOND.subarray(2),
  ];
  // Its first fragment ends like a JPEG image, which only the table overrules.
  const LOOKALIKE = [
    Uint8Array.of(1, 1, 0xff, 0xd9),
    Uint8Array.of(2, 2),
    Uint8Array.of(3, 3),
  ];

  it.each([
    [
      'one fragment each when the counts match, whatever a wrong table says',
      withTable([0, 3], jpeg(1), jpeg(2)),
      [[...jpeg(1)], [...jpeg(2)]],
    ],
    [
      'End Of Image markers when a table entry starts no fragment',
      withTable([0, 3], ...HALVES),
      [[...FIRST], [...SECOND]],
    ],
    [
      'End Of Image markers when the table entries run backwards',
      withTable([20, 0], ...HALVES),
      [[...FIRST], [...SECOND]],
    ],
    [
      'End Of Image markers when the table has an entry too few',
      withTable([0], ...HALVES),
      [[...FIRST], [...SECOND]],
    ],
    [
      'a table whose entries each start a fragment, past an End Of Image inside a frame',
      withTable([0, 22], ...LOOKALIKE),
      [
        [1, 1, 0xff, 0xd9, 2, 2],
        [3, 3],
      ],
    ],
  ])('frames by %s', (_name, value, frames) => {
    expect(bytesOf(splitEncapsulatedFrames(value, 2))).toEqual(frames);
  });

  it('rejects fragments that do not make the declared frame count', () => {
    const value = encapsulatedPixelData({
      frames: [[jpeg(1)], [jpeg(2)], [jpeg(3)]],
    });

    expect(() => splitEncapsulatedFrames(value, 2)).toThrow(
      /found 3 frames in 3 fragments; the header declares 2/
    );
  });
});
