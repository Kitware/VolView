import type { DicomDataset } from './dicomDataset';
import { findElement, sequenceItems } from './dicomDataset';
import { getDatasetText } from './datasetAccess';
import { Tags } from './dicomTags';
import {
  firstMappedOf,
  inferredDescriptorWarnings,
  lacking,
  lengthWarnings,
  lutDataBits,
  readLutDescriptor,
  readLutTable,
  type DeclaredLut,
  type LutWarning,
} from './lutData';

/** A Modality LUT Sequence item: the table that replaces Rescale Slope and Intercept. */
export type ModalityLut = Readonly<{
  /** The stored value the first entry stands for. */
  firstMapped: number;
  /** Bits of each output value, which is unsigned. */
  bits: number;
  values: Uint16Array;
}>;

// X-Ray Angiographic, X-Ray Radiofluoroscopic and the retired biplane image
// carry a table that turns stored values back into beam intensity. Their
// stored values are the ones meant for display (PS3.3 C.8.7.1.1.2), so
// viewers leave it unapplied.
const DISPLAYED_AS_STORED = new Set([
  '1.2.840.10008.5.1.4.1.1.12.1',
  '1.2.840.10008.5.1.4.1.1.12.2',
  '1.2.840.10008.5.1.4.1.1.12.3',
]);

/** The items that carry LUT Data, unless the SOP class displays stored values. */
const tableItems = (dataset: DicomDataset | undefined) => {
  if (!dataset) return [];
  const sopClass = getDatasetText(dataset, Tags.SOPClassUID);
  if (DISPLAYED_AS_STORED.has(sopClass)) return [];
  return sequenceItems(dataset, Tags.ModalityLUTSequence).filter((item) => {
    const data = findElement(item, Tags.LUTData)?.values;
    return data !== undefined && 'values' in data && data.values.length > 0;
  });
};

/** An item's descriptor, without a bit depth no lookup can yield. */
const declaredBy = (item: DicomDataset): DeclaredLut => {
  const declared = readLutDescriptor(item, Tags.LUTDescriptor);
  const { bits } = declared;
  const usable = bits !== undefined && bits >= 1 && bits <= 16;
  return usable ? declared : { ...declared, bits: undefined };
};

/**
 * The table to apply: the first item whose descriptor places it by its first
 * mapped value, which nothing else in the file stands in for. A count or bit
 * depth it lacks is read from its LUT Data, as `readLutTable` reads it.
 */
function tableOf(items: DicomDataset[]) {
  const found = items
    .map((item) => ({ item, declared: declaredBy(item) }))
    .find(({ declared }) => declared.first !== undefined);
  const first = found?.declared.first;
  if (!found || first === undefined) return undefined;
  const { item, declared } = found;
  const data = findElement(item, Tags.LUTData);
  return {
    data,
    declared,
    first,
    bits: declared.bits ?? lutDataBits(data, declared.entries),
  };
}

/** Bits of the values an applied Modality LUT yields, or undefined with none. */
export const modalityLutBits = (dataset: DicomDataset | undefined) =>
  tableOf(tableItems(dataset))?.bits;

/** The Modality LUT to apply to a data set's stored values, if it has one. */
export function readModalityLut(
  dataset: DicomDataset,
  littleEndian: boolean
): ModalityLut | undefined {
  const table = tableOf(tableItems(dataset));
  if (!table) return undefined;
  const values = readLutTable(table.data, table.declared, littleEndian)?.values;
  return (
    values && {
      firstMapped: firstMappedOf(dataset, table.first),
      bits: table.bits,
      values,
    }
  );
}

/**
 * What the user should hear about a Modality LUT: that its descriptor lacked
 * values, and whether the table was applied regardless, or that its table
 * holds more or fewer entries than its descriptor declares. A table without a
 * first mapped value is left unapplied, as DCMTK leaves one whose descriptor
 * is incomplete, so Rescale Slope and Intercept apply instead.
 */
export function modalityLutWarnings(
  dataset: DicomDataset,
  littleEndian: boolean
): LutWarning[] {
  const items = tableItems(dataset);
  if (items.length === 0) return [];
  const table = tableOf(items);
  if (!table)
    return [
      [
        'Modality LUT not applied',
        `The Modality LUT Descriptor ${lacking(declaredBy(items[0]))}, so ` +
          'its table was not applied. Pixel values are the stored values, ' +
          'rescaled by Rescale Slope and Intercept where the file gives them.',
      ],
    ];
  const read = readLutTable(table.data, table.declared, littleEndian);
  if (!read) return [];
  const { declared, first, bits } = table;
  const entries = declared.entries ?? read.values.length;
  return [
    ...inferredDescriptorWarnings(
      'Modality LUT',
      declared,
      { entries, first, bits },
      'Its table was applied'
    ),
    ...(declared.entries === undefined
      ? []
      : lengthWarnings(
          { names: ['Modality'], noun: 'LUT' },
          read.held,
          entries,
          'its descriptor'
        )),
  ];
}
