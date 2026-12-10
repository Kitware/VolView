import { describe, expect, it } from 'vitest';
import { concatBytes } from '../../utils';
import { decodeCodecFrames, type CodecJob } from '../codecFrames';
import { decodeNativeFrames, type NativePixelFormat } from '../nativeFrame';
import { storedWordBytes } from '@/tests/nativePixelDicom';

const SHAPE = { columns: 3, rows: 2, components: 1, bytesPerSample: 2 };

// Three frames of signed 12 bit samples, each rescaled its own way.
const formatsWith = (highBit: number) =>
  [0, 1, 2].map(
    (frame): NativePixelFormat => ({
      rows: 2,
      columns: 3,
      samplesPerPixel: 1,
      photometricInterpretation: 'MONOCHROME2',
      planar: false,
      bitsAllocated: 16,
      bitsStored: 12,
      highBit,
      signed: true,
      littleEndian: true,
      rescaleSlope: frame + 1,
      rescaleIntercept: -100 * frame,
    })
  );

const WORDS = [
  [0x000, 0x7ff, 0x800, 0xfff, 0x123, 0x456],
  [0x001, 0x002, 0xc00, 0x028, 0x033, 0xc00],
  [0x7fe, 0x801, 0x400, 0x0ff, 0xf00, 0x00f],
];

const framesOf = (words: number[][]) =>
  words.map((frame) => storedWordBytes(frame));

// Each frame's codestream is its samples.
const storedCodec = (frame: Uint8Array) => ({
  shape: SHAPE,
  precision: 12,
  samples: frame.slice(),
});

const jobOf = (
  frames: Uint8Array[],
  formats: NativePixelFormat[]
): CodecJob => ({
  codec: 'rle',
  frames,
  firstFrame: 0,
  shape: SHAPE,
  photometricInterpretation: 'MONOCHROME2',
  formats,
  keepsPrecision: false,
  target: 'Int16Array',
});

const HIGH_WORDS = WORDS.map((frame) => frame.map((word) => word << 4));

describe('decodeCodecFrames', () => {
  it.each([
    ['in the low bits', 11, WORDS],
    ['under a High Bit every word agrees with', 15, HIGH_WORDS],
    [
      'under a High Bit one frame sets a bit below',
      15,
      WORDS.map((frame, index) =>
        frame.map((word) => (word << 4) | (index === 2 ? 1 : 0))
      ),
    ],
  ])(
    'finishes frames whose samples sit %s as reading them joined does',
    (_name, highBit, words) => {
      const frames = framesOf(words);
      const formats = formatsWith(highBit);

      const pixels = decodeCodecFrames(storedCodec, jobOf(frames, formats));

      expect(pixels).toEqual(
        decodeNativeFrames(concatBytes(frames), formats, Int16Array, 3)
      );
      expect(pixels.data).toBeInstanceOf(Int16Array);
    }
  );

  it.each([
    ['in the low bits', 11, WORDS],
    ['under a High Bit the frames before agree with', 15, HIGH_WORDS],
  ])(
    'keeps the frames before one that does not decode, samples %s',
    (_name, highBit, words) => {
      const frames = framesOf(words);
      const formats = formatsWith(highBit);
      const failing = (frame: Uint8Array) => {
        if (frame === frames[2]) throw new Error('corrupt');
        return storedCodec(frame);
      };

      const pixels = decodeCodecFrames(failing, jobOf(frames, formats));

      const { missing, ...decoded } = pixels;
      expect(decoded).toEqual(
        decodeNativeFrames(
          concatBytes(frames.slice(0, 2)),
          formats,
          Int16Array,
          2
        )
      );
      expect(missing?.message).toBe('RLE frame 3 did not decode: corrupt');
    }
  );

  const unsigned = [0xfff, 0xc18, 0x7ff, 0x000, 0x001, 0x800];
  it.each([
    ['a JPEG-LS', 'jpegLs', undefined, false, unsigned],
    ['an unsigned JPEG 2000', 'jpeg2000', false, true, unsigned],
    ['an unsigned HTJ2K', 'htj2k', false, true, unsigned],
    [
      'a signed JPEG 2000',
      'jpeg2000',
      true,
      false,
      [0xffff, 0xfc18, 0x7ff, 0x000, 0x001, 0xf800],
    ],
  ] as const)(
    'decodes %s codestream below Bits Stored to its signed values',
    (_name, codec, signed, keepsPrecision, words) => {
      const formats = formatsWith(15)
        .slice(0, 1)
        .map((format) => ({
          ...format,
          bitsStored: 16,
          rescaleSlope: 1,
          rescaleIntercept: 0,
        }));
      const decode = (frame: Uint8Array) => ({
        ...storedCodec(frame),
        ...(signed !== undefined && { signed }),
      });

      const pixels = decodeCodecFrames(decode, {
        ...jobOf(framesOf([[...words]]), formats),
        codec,
        keepsPrecision,
      });

      expect(Array.from(pixels.data)).toEqual([-1, -1000, 2047, 0, 1, -2048]);
    }
  );

  it('fails when the first frame does not decode', () => {
    const frames = framesOf(WORDS);

    expect(() =>
      decodeCodecFrames(
        () => {
          throw new Error('corrupt');
        },
        jobOf(frames, formatsWith(11))
      )
    ).toThrow('RLE frame 1 did not decode: corrupt');
  });
});
