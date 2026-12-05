import { Decoder } from '@cornerstonejs/jpeg-lossless-decoder-js';
import type { FrameCodec, FrameShape } from './codecFrames';

// The library decodes color above 8 bits as if each pixel held one sample.
class ColorWordDecoder extends Decoder {
  getValue8(index: number, compOffset = 0) {
    return this.numComp === 3
      ? this.getValueRGB(index, compOffset)
      : super.getValue8(index);
  }

  setValue8(index: number, val: number, compOffset = 0) {
    if (this.numComp === 3) this.setValueRGB(index, val, compOffset);
    else super.setValue8(index, val);
  }

  outputSingle(PRED: number[]) {
    if (this.numComp === 3) this.outputRGB(PRED);
    else super.outputSingle(PRED);
  }
}

/**
 * Lossless JPEG (process 14) at any precision, into samples as wide as the
 * header allocates rather than as the stream's precision alone implies.
 */
export const jpegLosslessFrameCodec =
  ({ bytesPerSample }: FrameShape): FrameCodec =>
  (frame) => {
    const decoder = new ColorWordDecoder();
    const decoded = decoder.decode(
      frame.buffer as ArrayBuffer,
      frame.byteOffset,
      frame.length,
      bytesPerSample
    );
    const { dimX, dimY, numComp, precision } = decoder.frame;
    return {
      precision,
      shape: {
        columns: dimX,
        rows: dimY,
        components: numComp,
        bytesPerSample: decoded.BYTES_PER_ELEMENT,
      },
      samples: new Uint8Array(
        decoded.buffer,
        decoded.byteOffset,
        decoded.byteLength
      ),
    };
  };
