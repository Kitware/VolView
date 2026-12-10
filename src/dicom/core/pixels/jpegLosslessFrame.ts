import { Decoder } from '@cornerstonejs/jpeg-lossless-decoder-js';
import type { FrameCodec, FrameShape } from './codecFrames';
import { bytesOf } from '../utils';

/**
 * The library decodes color above 8 bits as if each pixel held one sample,
 * ignores the point transform, starts predicting over (ITU-T T.81 H.1.2.1)
 * only at the start of a scan, and averages predictor 7 without rounding
 * down (T.81 Table H.1).
 */
class ColorWordDecoder extends Decoder {
  /** The row the current restart interval starts on. */
  intervalRow = 0;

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

  decodeUnit(prev: number[], temp: number[], index: number[]) {
    if (this.restarting) {
      this.intervalRow = this.yLoc;
      this.restarting = false;
    }
    return super.decodeUnit(prev, temp, index);
  }

  // Each restart interval starts over like the scan: its first sample is
  // predicted from 2^(P - Pt - 1) and the rest of its first row from the left.
  getPreviousX(compOffset = 0): number {
    if (this.xLoc > 0)
      return this.getValue8(this.yLoc * this.xDim + this.xLoc - 1, compOffset);
    if (this.yLoc > this.intervalRow) return this.getPreviousY(compOffset);
    return 1 << (this.frame.precision - this.scan.al - 1);
  }

  getPreviousY(compOffset = 0): number {
    return this.yLoc > this.intervalRow
      ? this.getValue8((this.yLoc - 1) * this.xDim + this.xLoc, compOffset)
      : this.getPreviousX(compOffset);
  }

  getPreviousXY(compOffset = 0): number {
    return this.xLoc > 0 && this.yLoc > this.intervalRow
      ? this.getValue8((this.yLoc - 1) * this.xDim + this.xLoc - 1, compOffset)
      : this.getPreviousY(compOffset);
  }

  select7(compOffset = 0): number {
    return (this.getPreviousX(compOffset) + this.getPreviousY(compOffset)) >> 1;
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
    // A point transform stores samples shifted right (ITU-T T.81 A.4).
    const pointTransform = decoder.scan.al;
    if (pointTransform > 0)
      for (let index = 0; index < decoded.length; index += 1)
        decoded[index] <<= pointTransform;
    const { dimX, dimY, numComp, precision } = decoder.frame;
    return {
      precision,
      shape: {
        columns: dimX,
        rows: dimY,
        components: numComp,
        bytesPerSample: decoded.BYTES_PER_ELEMENT,
      },
      samples: bytesOf(decoded),
    };
  };
