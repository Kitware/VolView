import { fromBlob, type ByteSource } from '@/src/dicom/core/source/byteSource';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { EXPLICIT_VR_LITTLE_ENDIAN } from '@/src/dicom/core/metadata/dicomLayout';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { stripPadding } from '@/src/dicom/core/utils';

/**
 * Structured headers for fixtures whose values are written as tag strings, as
 * a file holds them. Each value loses its padding, as the parser strips it.
 */
export const datasetFromTags = (
  tags: Iterable<readonly [string, string]>
): DicomDataset => ({
  elements: [...tags].map(([key, value]) => {
    const tag = key.replace('|', '').toUpperCase();
    const vr = 'LO';
    return {
      tag,
      group: parseInt(tag.slice(0, 4), 16),
      element: parseInt(tag.slice(4), 16),
      vr,
      values: {
        kind: 'text',
        values: value.split('\\').map((part) => stripPadding(vr, part)),
      },
    };
  }),
});

type UltrasoundRegion = Record<
  'deltaX' | 'deltaY' | 'unitsX' | 'unitsY',
  string
>;

/** A Sequence of Ultrasound Regions element holding these regions in order. */
export const ultrasoundRegionSequence = (
  regions: readonly UltrasoundRegion[]
): DicomDataset['elements'][number] => ({
  ...datasetFromTags([[Tags.SequenceOfUltrasoundRegions, '']]).elements[0],
  vr: 'SQ',
  values: {
    kind: 'sequence',
    items: regions.map((region) =>
      datasetFromTags([
        [Tags.PhysicalDeltaX, region.deltaX],
        [Tags.PhysicalDeltaY, region.deltaY],
        [Tags.PhysicalUnitsXDirection, region.unitsX],
        [Tags.PhysicalUnitsYDirection, region.unitsY],
      ])
    ),
  },
});

const noBytes = fromBlob(new Blob([]));

/** An instance as `readInstance` returns it, from a header built in memory. */
export const instanceFor = (
  dataset: DicomDataset,
  source: ByteSource = noBytes
): Instance =>
  Object.freeze({
    source,
    dataset,
    transferSyntaxUid: EXPLICIT_VR_LITTLE_ENDIAN,
  });
