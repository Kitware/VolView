import { describe, expect, it } from 'vitest';
import { embindFrameCodec, type EmbindDecoder } from '../embindFrames';

type Decoded = {
  info: ReturnType<EmbindDecoder['getFrameInfo']>;
  bytes: number[];
  interleaveMode?: number;
  /** Bytes of the heap the decoder reports as its decoded view; all by default. */
  viewLength?: number;
};

/** A codec build's decoder class, which decodes any frame to `decoded`. */
function decoderClass(decoded: Decoded) {
  const log: string[] = [];
  const heap = Uint8Array.from(decoded.bytes);
  class Decoder implements EmbindDecoder {
    getEncodedBuffer = (length: number) => new Uint8Array(length);
    decode = () => log.push('decode');
    getFrameInfo = () => decoded.info;
    getDecodedBuffer = () => heap.subarray(0, decoded.viewLength);
    delete = () => log.push('delete');
    getInterleaveMode =
      decoded.interleaveMode === undefined
        ? undefined
        : () => decoded.interleaveMode!;
  }
  return { Decoder, heap, log };
}

/** A header whose samples are as wide as the decoder's. */
const header = (bytesPerSample: number) => ({
  columns: 2,
  rows: 1,
  components: 1,
  bytesPerSample,
});

const info = (overrides: Partial<Decoded['info']>) => ({
  width: 2,
  height: 1,
  bitsPerSample: 8,
  componentCount: 1,
  ...overrides,
});

/** Decodes a 16-bit allocated frame to `decoded`, then clears the heap. */
function decodeWideFrame(decoded: Decoded) {
  const { Decoder, heap, log } = decoderClass(decoded);
  const frame = embindFrameCodec(Decoder, header(2))(new Uint8Array(3));
  heap.fill(0);
  return { frame, log };
}

describe('embindFrameCodec', () => {
  it('copies the samples off the heap and frees the decoder', () => {
    const { frame, log } = decodeWideFrame({
      info: info({ bitsPerSample: 12 }),
      bytes: [1, 2, 3, 4],
    });

    expect(frame).toEqual({
      shape: { columns: 2, rows: 1, components: 1, bytesPerSample: 2 },
      precision: 12,
      samples: Uint8Array.from([1, 2, 3, 4]),
      signed: false,
    });
    expect(log).toEqual(['decode', 'delete']);
  });

  it.each([
    ['only the view a build reports', false, [1, 2]],
    [
      'twice the view of a build that reports half its samples',
      true,
      [1, 2, 3, 4],
    ],
  ])('reads %s', (_name, halvesView, samples) => {
    const { Decoder } = decoderClass({
      info: info({ bitsPerSample: 12 }),
      bytes: [1, 2, 3, 4],
      viewLength: 2,
    });

    const frame = embindFrameCodec(Decoder, header(2), { halvesView })(
      new Uint8Array(3)
    );

    expect(Array.from(frame.samples)).toEqual(samples);
  });

  it('interleaves components a JPEG-LS stream returns as planes', () => {
    const { Decoder } = decoderClass({
      info: info({ componentCount: 3, bitsPerSample: 16 }),
      bytes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      interleaveMode: 0,
    });

    const { samples } = embindFrameCodec(Decoder, header(2))(new Uint8Array(3));

    expect(Array.from(samples)).toEqual([
      1, 2, 5, 6, 9, 10, 3, 4, 7, 8, 11, 12,
    ]);
  });

  it('keeps samples a stream already interleaves', () => {
    const { Decoder } = decoderClass({
      info: info({ componentCount: 3 }),
      bytes: [1, 2, 3, 4, 5, 6],
      interleaveMode: 2,
    });

    const { samples } = embindFrameCodec(Decoder, header(1))(new Uint8Array(3));

    expect(Array.from(samples)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it.each([
    ['signed', true, [0xff, 0xff, 0x05, 0x00]],
    ['unsigned', false, [0xff, 0x00, 0x05, 0x00]],
  ])(
    'widens %s 8 bit samples to the 16 bits the header allocates',
    (_name, isSigned, words) => {
      const { frame } = decodeWideFrame({
        info: info({ isSigned }),
        bytes: [0xff, 0x05],
      });

      expect(frame).toEqual({
        shape: { columns: 2, rows: 1, components: 1, bytesPerSample: 2 },
        precision: 8,
        samples: Uint8Array.from(words),
        signed: isSigned,
      });
    }
  );

  it('frees the decoder of a frame that does not decode', () => {
    const { Decoder, log } = decoderClass({ info: info({}), bytes: [] });
    class Failing extends Decoder {
      decode = () => {
        throw new Error('bad codestream');
      };
    }

    expect(() =>
      embindFrameCodec(Failing, header(1))(new Uint8Array(3))
    ).toThrow('bad codestream');
    expect(log).toEqual(['delete']);
  });

  it('refuses a codestream that states a frame larger than the header before decoding it', () => {
    const { Decoder, log } = decoderClass({ info: info({}), bytes: [] });
    const statedShape = () => ({ columns: 16000, rows: 16000, components: 1 });
    let constructed = false;
    class Counted extends Decoder {
      constructor() {
        super();
        constructed = true;
      }
    }

    expect(() =>
      embindFrameCodec(Counted, header(1), { statedShape })(new Uint8Array(3))
    ).toThrow(
      'the codestream states 16000x16000 with 1 samples; the header declares 2x1 with 1 samples'
    );
    expect(constructed).toBe(false);
    expect(log).toEqual([]);
  });

  it.each([
    ['the size the header declares', { columns: 2, rows: 1, components: 1 }],
    [
      'a smaller size, judged once decoded',
      { columns: 1, rows: 0, components: 1 },
    ],
  ])('decodes a codestream that states %s', (_name, stated) => {
    const { Decoder } = decoderClass({ info: info({}), bytes: [1, 2] });

    const frame = embindFrameCodec(Decoder, header(1), {
      statedShape: () => stated,
    })(new Uint8Array(3));

    expect(Array.from(frame.samples)).toEqual([1, 2]);
  });

  it.each([
    ['width', { width: 0, height: 0, componentCount: 0 }],
    ['component count', { componentCount: 0 }],
  ])(
    'calls a frame that decodes to a %s of 0 corrupt and frees the decoder',
    (_name, overrides) => {
      const { Decoder, log } = decoderClass({
        info: info(overrides),
        bytes: [],
      });

      expect(() =>
        embindFrameCodec(Decoder, header(1))(new Uint8Array(3))
      ).toThrow('the codestream is corrupt');
      expect(log).toEqual(['decode', 'delete']);
    }
  );
});
