import type { ByteSource } from '../source/byteSource';
import type { DicomDataset } from '../metadata/dicomDataset';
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
 * its SOP Instance UID; one that has none by its key, and by this object when
 * it has no key either.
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
  /**
   * Identifies an instance that has no SOP Instance UID, from where its reader
   * read it, so a later read of the same file is the same instance.
   */
  key?: string;
}>;

export type ReadInstanceOptions = {
  /** Given a header nothing else reads, so it may take the header's buffer. */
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
  const dataset = await (
    options.readDataset ??
    (await import('../metadata/readDataset')).readPublicDataset
  )(header);
  signal.throwIfAborted();
  return Object.freeze({
    source,
    dataset,
    layout,
    transferSyntaxUid,
    pixelData,
  });
}
