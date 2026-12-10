import { concatBytes, toAscii } from '../utils';

const SOI_LENGTH = 2;
const SOS = 0xda;
/** The segments a JPEG decoder reads the color space from, by marker code. */
const COLOR_SEGMENTS = new Map([
  [0xe0, 'JFIF'],
  [0xee, 'Adobe'],
]);

// An Adobe APP14 segment whose transform is 0: components are stored as they are.
// prettier-ignore
const ADOBE_NO_TRANSFORM = Uint8Array.from([
  0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00,
  0x00, 0x00, 0x00,
]);

type JpegSegment = {
  code: number;
  payload: Uint8Array;
};

/** Each marker segment ahead of the first scan, where decoders find the color space. */
function* segmentsBeforeScan(frame: Uint8Array): Generator<JpegSegment, void> {
  let at = SOI_LENGTH;
  while (at + 4 <= frame.length && frame[at] === 0xff) {
    const code = frame[at + 1];
    // Any marker may be preceded by 0xFF fill bytes (ISO 10918-1 B.1.1.2).
    if (code === 0xff) {
      at += 1;
      continue;
    }
    if (code === SOS) return;
    const end = at + 2 + ((frame[at + 2] << 8) | frame[at + 3]);
    yield { code, payload: frame.subarray(at + 4, end) };
    at = end;
  }
}

/** Whether a JFIF or Adobe segment ahead of the first scan states the color space. */
const statesColorSpace = (frame: Uint8Array) =>
  [...segmentsBeforeScan(frame)].some(({ code, payload }) => {
    const name = COLOR_SEGMENTS.get(code);
    return name && toAscii(payload.subarray(0, name.length)) === name;
  });

// Start of frame markers are C0 to CF, less the three that define tables.
const isStartOfFrame = (code: number) =>
  code >= 0xc0 && code <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(code);

/** Bits per sample the frame header of a JPEG stream declares, or undefined. */
export const jpegPrecision = (frame: Uint8Array) =>
  [...segmentsBeforeScan(frame)].find(({ code }) => isStartOfFrame(code))
    ?.payload[0];

// The start of frame marker of a JPEG-LS stream (ITU-T T.87 C.2.2).
const JPEG_LS_START_OF_FRAME = 0xf7;
// A JPEG-LS preset parameters segment, and its oversize image dimension id (T.87 C.2.4.1.4).
const JPEG_LS_PRESET = 0xf8;
const OVERSIZE_DIMENSION = 4;

/** A big-endian unsigned integer of `length` bytes. */
const readUint = (bytes: Uint8Array, at: number, length: number) =>
  bytes
    .subarray(at, at + length)
    .reduce((value, byte) => value * 256 + byte, 0);

/** The rows and columns a JPEG-LS oversize image dimension segment states, or 0. */
function oversizeDimension(segments: JpegSegment[]) {
  const payload = segments.find(
    ({ code, payload: bytes }) =>
      code === JPEG_LS_PRESET && bytes[0] === OVERSIZE_DIMENSION
  )?.payload;
  if (!payload) return { rows: 0, columns: 0 };
  const width = payload[1];
  return {
    rows: readUint(payload, 2, width),
    columns: readUint(payload, 2 + width, width),
  };
}

/**
 * The rows and columns a frame header states. A JPEG-LS header of 0 takes
 * them from an oversize image dimension segment.
 */
function statedSize({ code, payload }: JpegSegment, segments: JpegSegment[]) {
  const rows = (payload[1] << 8) | payload[2];
  const columns = (payload[3] << 8) | payload[4];
  if (code !== JPEG_LS_START_OF_FRAME || (rows && columns))
    return { rows, columns };
  const oversize = oversizeDimension(segments);
  return { rows: rows || oversize.rows, columns: columns || oversize.columns };
}

/**
 * The size the frame header of a JPEG or JPEG-LS stream states, or undefined.
 * Rows of 0 are otherwise stated later in the stream.
 */
export function jpegStatedShape(frame: Uint8Array) {
  const segments = [...segmentsBeforeScan(frame)];
  const start = segments.find(
    ({ code }) => isStartOfFrame(code) || code === JPEG_LS_START_OF_FRAME
  );
  if (!start || start.payload.length < 6) return undefined;
  return { ...statedSize(start, segments), components: start.payload[5] };
}

/**
 * A JPEG frame whose header says RGB, marked so a decoder does not take its
 * three components for YCbCr, as it does for a stream that says nothing.
 * A stream that states its own color space is left to say so.
 */
export const asStoredRgb = (frame: Uint8Array) =>
  statesColorSpace(frame)
    ? frame
    : concatBytes([
        frame.subarray(0, SOI_LENGTH),
        ADOBE_NO_TRANSFORM,
        frame.subarray(SOI_LENGTH),
      ]);
