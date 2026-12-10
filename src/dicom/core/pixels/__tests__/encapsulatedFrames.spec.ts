import { describe, expect, it } from 'vitest';
import {
  combine,
  encapsulatedPixelData,
  SEQUENCE_DELIMITER,
  sequenceItem,
} from '@/tests/specs/syntheticDicom';
import { splitEncapsulatedFrames } from '../encapsulatedFrames';

const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];

/** A JPEG-framed codestream whose body is `body`. */
const jpeg = (...body: number[]) => Uint8Array.from([...SOI, ...body, ...EOI]);

/** The bytes of each frame a split found, which must be every frame declared. */
const bytesOf = ({
  frames,
  missing,
}: ReturnType<typeof splitEncapsulatedFrames>) => {
  expect(missing).toBeUndefined();
  return frames.map((frame) => [...frame]);
};

/** A delimited value whose Basic Offset Table holds exactly `offsets`. */
const withTable = (offsets: number[], ...fragments: Uint8Array[]) =>
  combine(
    sequenceItem(new Uint8Array(Uint32Array.from(offsets).buffer)),
    ...fragments.map(sequenceItem),
    SEQUENCE_DELIMITER
  );

describe('splitEncapsulatedFrames', () => {
  // Fragments of two frames, each cut in two.
  const FIRST = jpeg(1, 1);
  const SECOND = jpeg(2, 2);
  const HALVES = [
    FIRST.subarray(0, 2),
    FIRST.subarray(2),
    SECOND.subarray(0, 2),
    SECOND.subarray(2),
  ];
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

  it.each([
    ['zero padding', [0, 0, 0, 0, 0, 0, 0, 0], true],
    ['one pad byte and then other bytes', [0, 0, 5], false],
    ['more zero padding than the last ten bytes hold', Array(9).fill(0), false],
  ])(
    'takes an End Of Image followed by %s as the end of a frame: %s',
    (_name, padding, ends) => {
      const first = Uint8Array.from([...jpeg(1), ...padding]);
      const tail = Uint8Array.of(1, 0xff, 0xd9);
      const fragments = [first, tail, jpeg(2)];

      const split = splitEncapsulatedFrames(
        encapsulatedPixelData({ frames: [fragments] }),
        2
      );

      expect(bytesOf(split)).toEqual(
        ends ? [[...first], [...tail]] : [[...first, ...tail], [...jpeg(2)]]
      );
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
    const value = combine(
      sequenceItem(Uint8Array.from([0, 0])),
      sequenceItem(jpeg(1)),
      SEQUENCE_DELIMITER
    );

    expect(bytesOf(splitEncapsulatedFrames(value, 1))).toEqual([[...jpeg(1)]]);
  });

  it('reads a value that ends after its last item without a delimiter', () => {
    const value = combine(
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
    const value = combine(
      encapsulatedPixelData({ frames: [[jpeg(1)], [jpeg(2)]] }),
      Uint8Array.from([0xfc, 0xff, 0xfc, 0xff, 4, 0, 0, 0, 9, 9, 9, 9])
    );

    expect(bytesOf(splitEncapsulatedFrames(value, 2))).toHaveLength(2);
  });

  it('keeps an odd item length as written', () => {
    const odd = jpeg(1, 2, 3).subarray(0, 6);
    const value = combine(
      sequenceItem(new Uint8Array()),
      sequenceItem(odd),
      sequenceItem(jpeg(2)),
      SEQUENCE_DELIMITER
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
      'the item at byte 8 needs 5 bytes; 4 remain',
    ],
    [
      'an item head cut short',
      encapsulatedPixelData({ frames: [[jpeg(1)], [jpeg(2)]] }).subarray(0, 12),
      'an item head at byte 8 is cut short',
    ],
    [
      'a tag that is not an item',
      combine(
        sequenceItem(new Uint8Array()),
        Uint8Array.from([0xe0, 0x7f, 0x10, 0, 2, 0, 0, 0, 1, 2])
      ),
      'expected an item at byte 8, found tag (7fe0,10)',
    ],
    [
      'an item of undefined length',
      combine(
        sequenceItem(new Uint8Array()),
        Uint8Array.from([0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff])
      ),
      'the item at byte 8 has an undefined length',
    ],
    ['no offset table item', SEQUENCE_DELIMITER, 'no Basic Offset Table item'],
    [
      'no fragments',
      combine(sequenceItem(new Uint8Array()), SEQUENCE_DELIMITER),
      'no fragments',
    ],
  ])('finds no frame in %s, and says why', (_name, value, missing) => {
    const split = splitEncapsulatedFrames(value, 2);

    expect(split.frames).toEqual([]);
    expect(split.missing?.message).toBe(
      `Malformed encapsulated Pixel Data after 0 of 2 frames: ${missing}`
    );
  });

  it.each([
    [
      'fragments that end in no End Of Image, one each',
      encapsulatedPixelData({
        frames: [[Uint8Array.of(1, 1)], [Uint8Array.of(2, 2)]],
      }),
      [
        [1, 1],
        [2, 2],
      ],
      'Encapsulated Pixel Data holds 2 of 3 frames',
    ],
    [
      'JPEG frames before a malformed offset table that no rule needs',
      combine(
        sequenceItem(Uint8Array.from([0, 0])),
        sequenceItem(jpeg(1)),
        SEQUENCE_DELIMITER
      ),
      [[...jpeg(1)]],
      'Encapsulated Pixel Data holds 1 of 3 frames',
    ],
    [
      'the frames before an item cut short, by End Of Image though as many fragments as frames are left',
      combine(
        sequenceItem(new Uint8Array()),
        ...HALVES.map(sequenceItem)
      ).subarray(0, -1),
      [[...FIRST]],
      'Malformed encapsulated Pixel Data after 1 of 3 frames: the item at byte 40 needs 4 bytes; 3 remain',
    ],
  ])(
    'gives %s, and says why the rest are missing',
    (_name, value, frames, missing) => {
      const split = splitEncapsulatedFrames(value, 3);

      expect(split.frames.map((frame) => [...frame])).toEqual(frames);
      expect(split.missing?.message).toBe(missing);
    }
  );

  it.each([
    [
      'a single frame',
      combine(
        sequenceItem(new Uint8Array()),
        ...HALVES.slice(0, 2).map(sequenceItem)
      ),
      1,
      [],
      'after 0 of 1 frames: the item at byte 18 needs 4 bytes; 3 remain',
    ],
    [
      'frames an offset table marks',
      withTable([0, 22], ...HALVES).subarray(0, -SEQUENCE_DELIMITER.length),
      2,
      [[...FIRST]],
      'after 1 of 2 frames: the item at byte 48 needs 4 bytes; 3 remain',
    ],
  ])(
    'keeps none of %s that continues in an item cut short',
    (_name, value, frameCount, frames, missing) => {
      const split = splitEncapsulatedFrames(value.subarray(0, -1), frameCount);

      expect(split.frames.map((frame) => [...frame])).toEqual(frames);
      expect(split.missing?.message).toBe(
        `Malformed encapsulated Pixel Data ${missing}`
      );
    }
  );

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

  it.each([
    [
      'one fragment each',
      encapsulatedPixelData({ frames: [[jpeg(1)], [jpeg(2)], [jpeg(3)]] }),
    ],
    [
      'a table that skips the first fragment',
      withTable([13, 26], jpeg(1), jpeg(2), jpeg(3)),
    ],
  ])(
    'keeps the declared number of frames when %s finds more, as pydicom does',
    (_name, value) => {
      expect(bytesOf(splitEncapsulatedFrames(value, 2))).toEqual([
        [...jpeg(1)],
        [...jpeg(2)],
      ]);
    }
  );
});
