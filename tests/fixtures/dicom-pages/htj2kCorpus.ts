import createOpenJpeg from '@cornerstonejs/codec-openjpeg/wasmjs';
import createOpenJph, { type HTJ2KEncoder } from '@cornerstonejs/codec-openjph';
import { element } from '../oct/dicom';
import {
  combine,
  elementHeader,
  encapsulatedPixelData,
  part10File,
  rawElement,
} from '../../specs/syntheticDicom';

const HTJ2K_LOSSLESS = '1.2.840.10008.1.2.4.201';
const JPEG2000_LOSSLESS = '1.2.840.10008.1.2.4.90';
const SECONDARY_CAPTURE = '1.2.840.10008.5.1.4.1.1.7';
const MULTIFRAME_WORD_SC = '1.2.840.10008.5.1.4.1.1.7.3';
const [columns, rows] = [64, 48];
// Ssiz of the first component, counted from the SOC marker (ITU-T T.800 A.5.1).
const FIRST_SSIZ = 2 + 40;

const us = (tag: string, value: number) =>
  rawElement(
    parseInt(tag.slice(0, 4), 16),
    parseInt(tag.slice(4), 16),
    'US',
    new Uint8Array(Uint16Array.of(value).buffer)
  );

/** Signed samples of `bits` bits spanning the whole range, distinct per frame. */
const frameSamples = (frame: number, bits: number) =>
  Int16Array.from({ length: columns * rows }, (_, index) => {
    const x = index % columns;
    const y = Math.floor(index / columns);
    return ((x * 61 + y * 17 + frame * 997) % (1 << bits)) - (1 << (bits - 1));
  });

/** A lossless codestream of one component of `bits` bit samples. */
function encode(
  encoder: HTJ2KEncoder,
  samples: Uint8Array,
  { bits, signed }: { bits: number; signed: boolean }
) {
  try {
    encoder
      .getDecodedBuffer({
        width: columns,
        height: rows,
        bitsPerSample: bits,
        componentCount: 1,
        isSigned: signed,
        isUsingColorTransform: false,
      })
      .set(samples);
    encoder.encode();
    return encoder.getEncodedBuffer().slice();
  } finally {
    encoder.delete();
  }
}

type SignedFile = Readonly<{
  sopClass: string;
  transferSyntax: string;
  /** The root of the file's study, series and instance UIDs. */
  uids: string;
  bitsAllocated: number;
  bitsStored: number;
  frames: Uint8Array[];
}>;

/** Signed monochrome frames, one codestream each, with no geometry. */
function signedFile(file: SignedFile) {
  const { sopClass, uids, bitsStored, frames } = file;
  const dataset = combine(
    element('00080016', 'UI', sopClass),
    element('00080018', 'UI', `${uids}.3`),
    element('00080060', 'CS', 'OT'),
    element('0020000d', 'UI', `${uids}.1`),
    element('0020000e', 'UI', `${uids}.2`),
    us('00280002', 1),
    element('00280004', 'CS', 'MONOCHROME2'),
    ...(frames.length > 1
      ? [element('00280008', 'IS', String(frames.length))]
      : []),
    us('00280010', rows),
    us('00280011', columns),
    us('00280100', file.bitsAllocated),
    us('00280101', bitsStored),
    us('00280102', bitsStored - 1),
    us('00280103', 1),
    elementHeader(0x7fe0, 0x0010, 'OB', 0xffffffff),
    encapsulatedPixelData({ frames: frames.map((frame) => [frame]) })
  );
  return part10File(sopClass, `${uids}.3`, file.transferSyntax, dataset);
}

/** Three signed 12 bit frames, losslessly HTJ2K encoded, with no geometry. */
export async function htj2kSignedFrames() {
  const openJph = await createOpenJph();
  return signedFile({
    sopClass: MULTIFRAME_WORD_SC,
    transferSyntax: HTJ2K_LOSSLESS,
    uids: '1.2.826.0.1.3680043.10.999.3',
    bitsAllocated: 16,
    bitsStored: 12,
    frames: [0, 1, 2].map((frame) =>
      encode(
        new openJph.HTJ2KEncoder(),
        new Uint8Array(frameSamples(frame, 12).buffer),
        { bits: 12, signed: true }
      )
    ),
  });
}

/**
 * One frame of signed 8 bit samples, lossless JPEG 2000. The samples are
 * encoded unsigned, which level shifts them by -128, and the component is
 * then marked signed, so the codestream holds the signed samples as they are
 * (ITU-T T.800 G.1.2).
 */
export async function jpeg2000Signed8Bit() {
  const openJpeg = await createOpenJpeg();
  const codestream = encode(
    new openJpeg.J2KEncoder(),
    Uint8Array.from(frameSamples(0, 8), (sample) => sample + 128),
    { bits: 8, signed: false }
  );
  const siz = (codestream[2] << 8) | codestream[3];
  if (siz !== 0xff51 || codestream[FIRST_SSIZ] !== 7)
    throw new Error('Expected an unsigned 8 bit SIZ right after SOC');
  codestream[FIRST_SSIZ] = 0x80 | 7;
  return signedFile({
    sopClass: SECONDARY_CAPTURE,
    transferSyntax: JPEG2000_LOSSLESS,
    uids: '1.2.826.0.1.3680043.10.999.5',
    bitsAllocated: 8,
    bitsStored: 8,
    // A fragment holds an even number of bytes.
    frames: [
      codestream.length % 2
        ? combine(codestream, Uint8Array.of(0))
        : codestream,
    ],
  });
}
