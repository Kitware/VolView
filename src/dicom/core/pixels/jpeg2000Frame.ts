import type { FrameCodec } from './codecFrames';
import { dataViewOf } from '../utils';

// A codestream starts with SOC, then SIZ (ITU-T T.800 A.4.1, A.5.1).
const SOC_SIZ = [0xff, 0x4f, 0xff, 0x51];
// Offsets into SIZ: the reference grid's size and image offset, Csiz, then
// each component's Ssiz.
const XSIZ = 2 + 6;
const YSIZ = 2 + 10;
const XOSIZ = 2 + 14;
const YOSIZ = 2 + 18;
const COMPONENTS = 2 + 38;
const FIRST_SSIZ = 2 + 40;
const SIGNED = 0x80;

const startsWithSiz = (frame: Uint8Array) =>
  SOC_SIZ.every((byte, at) => frame[at] === byte);

/** The image size the SIZ segment of a JPEG 2000 or HTJ2K codestream states, or undefined. */
export function jpeg2000StatedShape(frame: Uint8Array) {
  if (frame.length < FIRST_SSIZ || !startsWithSiz(frame)) return undefined;
  const view = dataViewOf(frame);
  return {
    columns: view.getUint32(XSIZ) - view.getUint32(XOSIZ),
    rows: view.getUint32(YSIZ) - view.getUint32(YOSIZ),
    components: view.getUint16(COMPONENTS),
  };
}

/** The precision of a lone component that is signed and 8 bits or fewer. */
function signedNarrowPrecision(frame: Uint8Array) {
  if (!startsWithSiz(frame)) return undefined;
  const components = (frame[COMPONENTS] << 8) | frame[COMPONENTS + 1];
  const ssiz = frame[FIRST_SSIZ];
  const precision = (ssiz & ~SIGNED) + 1;
  return components === 1 && ssiz & SIGNED && precision <= 8
    ? precision
    : undefined;
}

/**
 * A JPEG 2000 codec that keeps the negative samples of a signed component of
 * 8 bits or fewer, which OpenJPEG's Cornerstone build clamps to 0 and up.
 * Such a component is decoded as unsigned, which level shifts it up by
 * 2^(P - 1) (ITU-T T.800 G.1.2), and shifted back.
 */
export const jpeg2000FrameCodec =
  (decode: FrameCodec): FrameCodec =>
  (frame) => {
    const precision = signedNarrowPrecision(frame);
    if (precision === undefined) return decode(frame);
    const unsigned = frame.slice();
    unsigned[FIRST_SSIZ] &= ~SIGNED;
    const decoded = decode(unsigned);
    const half = 1 << (precision - 1);
    const { samples } = decoded;
    const signed =
      decoded.shape.bytesPerSample === 1
        ? Int8Array.from(samples, (sample) => sample - half)
        : Int16Array.from(
            new Uint16Array(
              samples.buffer,
              samples.byteOffset,
              samples.length / 2
            ),
            (sample) => sample - half
          );
    return { ...decoded, samples: new Uint8Array(signed.buffer), signed: true };
  };
