import { concatBytes } from '../../utils';
import { EXPLICIT_VR_LITTLE_ENDIAN } from '../../metadata/dicomLayout';
import {
  elementHeader,
  ITEM_DELIMITER,
  itemHeader,
  part10File,
  rawElement,
  SEQUENCE_DELIMITER,
} from '@/tests/specs/syntheticDicom';

/**
 * A file whose undefined-length sequences each hold one undefined-length item
 * holding the next, `depth` deep, and then a Pixel Data element.
 */
export function deeplyNested(depth: number) {
  const open = concatBytes([
    elementHeader(0x0008, 0x1140, 'SQ', 0xffffffff),
    itemHeader(0xffffffff),
  ]);
  const close = concatBytes([ITEM_DELIMITER, SEQUENCE_DELIMITER]);
  return part10File(
    '1.2.840.10008.5.1.4.1.1.7',
    '1.2.826.0.1.3680043.10.998.9',
    EXPLICIT_VR_LITTLE_ENDIAN,
    concatBytes([
      ...Array<Uint8Array>(depth).fill(open),
      ...Array<Uint8Array>(depth).fill(close),
      rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(2)),
    ])
  );
}
