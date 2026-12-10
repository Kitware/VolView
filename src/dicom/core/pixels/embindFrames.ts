import type { FrameCodec, FrameShape } from './codecFrames';
import { planesAsInterleaved } from './color';

/** The decoder class every Cornerstone codec build exposes through Embind. */
export type EmbindDecoder = {
  getEncodedBuffer(length: number): Uint8Array;
  decode(): void;
  getFrameInfo(): {
    width: number;
    height: number;
    bitsPerSample: number;
    componentCount: number;
    isSigned?: boolean;
  };
  /** A view of the WASM heap, valid until the next call. */
  getDecodedBuffer(): Uint8Array;
  /** JPEG-LS only: 0 when the components come back as separate planes. */
  getInterleaveMode?(): number;
  /** The object lives on the WASM heap until this is called. */
  delete(): void;
};

/** The frame size a codestream's own header states, before it is decoded. */
type StatedShape = Readonly<{
  columns: number;
  rows: number;
  components: number;
}>;

const describeStated = ({ columns, rows, components }: StatedShape) =>
  `${columns}x${rows} with ${components} samples`;

/**
 * Refuses a codestream that states a frame larger than the header's before
 * the codec allocates it. Only a larger size is refused here: whether the
 * decoded frame matches the header is judged after decoding.
 */
function checkStated(stated: StatedShape | undefined, header: FrameShape) {
  if (
    stated &&
    (stated.columns > header.columns ||
      stated.rows > header.rows ||
      stated.components > header.components)
  )
    throw new Error(
      `the codestream states ${describeStated(stated)}; the header declares ${describeStated(header)}`
    );
}

/** One byte samples as 16 bit words, keeping the sign a codestream gives them. */
const widened = (samples: Uint8Array, signed: boolean) =>
  new Uint8Array(
    (signed
      ? Int16Array.from(
          new Int8Array(samples.buffer, samples.byteOffset, samples.length)
        )
      : Uint16Array.from(samples)
    ).buffer
  );

/** OpenJPEG reports a tile it could not decode only as an empty frame. */
function decodedInfo(decoder: EmbindDecoder) {
  const info = decoder.getFrameInfo();
  if (!info.width || !info.height || !info.componentCount)
    throw new Error('the codestream is corrupt');
  return info;
}

type EmbindOptions = {
  /** The 12 bit libjpeg-turbo build sizes its view as one byte a sample. */
  halvesView?: boolean;
  /** The frame size the codestream states, read before decoding. */
  statedShape?: (frame: Uint8Array) => StatedShape | undefined;
};

/**
 * `header` is the frame shape the DICOM header declares. A codestream of 8
 * bits or fewer returns one byte per sample even where the header allocates
 * two, so those samples are widened to match.
 */
export const embindFrameCodec =
  (
    Decoder: new () => EmbindDecoder,
    header: FrameShape,
    { halvesView = false, statedShape }: EmbindOptions = {}
  ): FrameCodec =>
  (frame) => {
    checkStated(statedShape?.(frame), header);
    const decoder = new Decoder();
    try {
      decoder.getEncodedBuffer(frame.length).set(frame);
      decoder.decode();
      const info = decodedInfo(decoder);
      const bytesPerSample = info.bitsPerSample > 8 ? 2 : 1;
      const components = info.componentCount;
      const view = decoder.getDecodedBuffer();
      const decoded = halvesView
        ? new Uint8Array(view.buffer, view.byteOffset, view.length * 2)
        : view;
      const planar = components > 1 && decoder.getInterleaveMode?.() === 0;
      const widen = bytesPerSample < header.bytesPerSample;
      // Interleaving and widening each copy off the heap before the decoder
      // is deleted, so the view is sliced only when neither runs.
      const interleaved = planar
        ? planesAsInterleaved(decoded, components, bytesPerSample)
        : decoded;
      let samples = interleaved;
      if (widen) samples = widened(interleaved, info.isSigned === true);
      else if (!planar) samples = decoded.slice();
      return {
        shape: {
          columns: info.width,
          rows: info.height,
          components,
          bytesPerSample: widen ? 2 : bytesPerSample,
        },
        precision: info.bitsPerSample,
        samples,
        signed: info.isSigned === true,
      };
    } finally {
      decoder.delete();
    }
  };
