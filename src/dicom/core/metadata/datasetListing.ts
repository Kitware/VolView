import type { DicomDataset, DicomElement } from './dicomDataset';
import { dictionaryEntry } from './dcmjsParser';
import { tagName } from './dicomLayout';

/** Values past this count are summarized so one long array cannot flood the listing. */
const SHOWN_VALUES = 16;
/** Long texts, such as an LT or UT report, are cut at this length. */
const SHOWN_CHARACTERS = 256;

export type DatasetRow = {
  tag: string;
  name: string;
  vr: string;
  value: string;
  /** Sequence nesting, 0 at the top level. */
  depth: number;
};

const join = (values: readonly unknown[]) => {
  const shown = values.slice(0, SHOWN_VALUES).join('\\');
  return values.length > SHOWN_VALUES
    ? `${shown}\\… (${values.length} values)`
    : shown;
};

const truncate = (text: string) =>
  text.length > SHOWN_CHARACTERS
    ? `${text.slice(0, SHOWN_CHARACTERS)}… (${text.length} characters)`
    : text;

function valueText({ values }: DicomElement) {
  switch (values.kind) {
    case 'text':
    case 'number':
      return join(values.values);
    case 'attributeTag':
      return join(
        values.values.map(({ group, element }) => tagName(group, element))
      );
    case 'sequence':
      return `${values.items.length} item${values.items.length === 1 ? '' : 's'}`;
    case 'bytes':
      return `${values.values.reduce((sum, bytes) => sum + bytes.length, 0)} bytes`;
    case 'omitted':
      return `${values.byteLength} bytes`;
    case 'unread':
      return `Not read: ${values.reason}`;
  }
}

/** Flattens a data set into display rows, nesting sequence items beneath their element. */
export function listDataset(dataset: DicomDataset, depth = 0): DatasetRow[] {
  return dataset.elements.flatMap((element) => {
    const row = {
      tag: tagName(element.group, element.element),
      name: dictionaryEntry(element.group, element.element)?.name ?? '',
      vr: element.vr,
      value: truncate(valueText(element)),
      depth,
    };
    if (element.values.kind !== 'sequence') return [row];
    return [
      row,
      ...element.values.items.flatMap((item) => listDataset(item, depth + 1)),
    ];
  });
}
