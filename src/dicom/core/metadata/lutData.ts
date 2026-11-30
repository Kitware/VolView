import type { DicomDataset } from './dicomDataset';
import { getDatasetTag } from './datasetAccess';
import { Tags } from './dicomTags';

/** 16 bit LUT Data words; `entries` defaults to every whole word. */
export const lutWords = (
  bytes: Uint8Array,
  littleEndian: boolean,
  entries = bytes.length >> 1
) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return Uint16Array.from({ length: entries }, (_, index) =>
    view.getUint16(index * 2, littleEndian)
  );
};

/** A table shorter than two bytes an entry holds one byte an entry, paired in OW words that big endian stores swapped. */
export const isNarrowTable = (bytes: Uint8Array, entries: number) =>
  bytes.length < entries * 2;

export const narrowTableValues = (
  bytes: Uint8Array,
  entries: number,
  littleEndian: boolean
) =>
  Uint16Array.from(bytes.subarray(0, entries), (byte, index) =>
    littleEndian ? byte : bytes[index ^ 1]
  );

/** A descriptor's first mapped value, signed only when the pixels are. */
export const firstMappedOf = (dataset: DicomDataset, first: number) =>
  Number(getDatasetTag(dataset, Tags.PixelRepresentation)) === 1 &&
  first > 0x7fff
    ? first - 0x10000
    : first;
