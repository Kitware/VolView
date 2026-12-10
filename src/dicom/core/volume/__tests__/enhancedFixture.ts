import type { DicomDataset } from '../../metadata/dicomDataset';
import { datasetFromTags } from '@/tests/dicomDataset';

export const tags = (values: Record<string, string>) =>
  datasetFromTags(Object.entries(values));

export function sequence(tag: string, items: DicomDataset[]) {
  return {
    tag,
    group: parseInt(tag.slice(0, 4), 16),
    element: parseInt(tag.slice(4), 16),
    vr: 'SQ',
    values: { kind: 'sequence' as const, items },
  };
}

export const groups = (
  items: Array<ReturnType<typeof sequence>>
): DicomDataset => ({
  elements: items,
});

/** An enhanced multiframe header: shared groups, one per-frame group per frame. */
export function enhanced(
  shared: DicomDataset,
  frames: DicomDataset[],
  root: Record<string, string> = {}
): DicomDataset {
  const header = tags({
    '00080016': '1.2.840.10008.5.1.4.1.1.2.1',
    '00280010': '2',
    '00280011': '2',
    '00280008': String(frames.length),
    '00280101': '16',
    ...root,
  });
  return {
    ...header,
    elements: [
      ...header.elements,
      sequence('52009229', [shared]),
      sequence('52009230', frames),
    ],
  };
}

export const positioned = (position: string) =>
  groups([sequence('00209113', [tags({ '00200032': position })])]);

/** A Pixel Measures functional group holding `spacing` and any `more` tags. */
export const measures = (spacing: string, more: Record<string, string> = {}) =>
  sequence('00289110', [tags({ '00280030': spacing, ...more })]);

/** A Plane Orientation functional group. */
export const oriented = (cosines: string) =>
  sequence('00209116', [tags({ '00200037': cosines })]);

export const ctShared = () =>
  groups([
    measures('.388672\\.388672'),
    oriented('-1\\0\\0\\0\\1\\0'),
    sequence('00289145', [tags({ '00281052': '-1024', '00281053': '1' })]),
  ]);

export const CONCATENATION_UID = '1.2.826.0.1.3680043.9.7.900';

/**
 * Part `number` of one enhanced CT stack split by Concatenation UID: frames at
 * the given z positions, the first of them frame `offset` of the whole.
 */
export const concatenationPart = (
  zs: number[],
  { number, offset }: { number: number; offset: number },
  root: Record<string, string> = {}
) =>
  enhanced(
    ctShared(),
    zs.map((z) => positioned(`0\\0\\${z}`)),
    {
      '00080018': `${CONCATENATION_UID}.${number}`,
      '00209161': CONCATENATION_UID,
      '00209162': String(number),
      '00209228': String(offset),
      ...root,
    }
  );

/** Every part of one concatenation, part i holding the frames at `zs[i]`. */
export const concatenation = (
  zs: number[][],
  root: Record<string, string> = {}
) =>
  zs.map((part, index) =>
    concatenationPart(
      part,
      { number: index + 1, offset: zs.slice(0, index).flat().length },
      root
    )
  );

/** Two frames at one position that differ only in Temporal Position Index. */
export function sharedPlaneTemporal() {
  const shared = ctShared();
  shared.elements.push(
    sequence('00209113', [tags({ '00200032': '10\\20\\30' })])
  );
  return enhanced(
    shared,
    [1, 2].map((time) =>
      groups([sequence('00209111', [tags({ '00209128': String(time) })])])
    )
  );
}
