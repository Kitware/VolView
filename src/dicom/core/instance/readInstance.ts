import type { ByteSource } from '../source/byteSource';
import { readPublicDataset, type DicomDataset } from '../metadata/dicomDataset';
import type { DicomLayout } from '../metadata/dicomLayout';
import {
  readDicomHeader,
  type PixelDataElement,
} from '../header/readDicomHeader';
import type { Awaitable } from '../utils';

/**
 * One parsed header and where its bytes live. The dataset omits private
 * elements, including those nested in public sequences; the source still
 * holds every original byte. Registries and volumes recognize an instance by
 * its SOP Instance UID, and by this object when it has none.
 */
export type Instance = Readonly<{
  source: ByteSource;
  dataset: DicomDataset;
  /** How the bytes opened. */
  layout?: DicomLayout;
  /** As the file meta names it, or as the data set's first element suggests. */
  transferSyntaxUid?: string;
  /** Absent when the header names no Pixel Data or its element head is cut short. */
  pixelData?: PixelDataElement;
}>;

export type ReadInstanceOptions = {
  readDataset?: (bytes: Uint8Array) => Awaitable<DicomDataset>;
};

/** Reads the header only, canceling the stream where Pixel Data begins. */
export async function readInstance(
  source: ByteSource,
  signal: AbortSignal,
  options: ReadInstanceOptions = {}
): Promise<Instance> {
  signal.throwIfAborted();
  const { header, layout, transferSyntaxUid, pixelData } =
    await readDicomHeader(source.read(signal));
  signal.throwIfAborted();
  const dataset = await (options.readDataset ?? readPublicDataset)(header);
  signal.throwIfAborted();
  return Object.freeze({
    source,
    dataset,
    layout,
    transferSyntaxUid,
    pixelData,
  });
}
