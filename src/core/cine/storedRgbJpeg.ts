const SOI_LENGTH = 2;
const SOS = 0xda;
const APP0 = 0xe0;
const APP14 = 0xee;

// Adobe APP14 with transform 0: the components are stored as they are.
// prettier-ignore
const ADOBE_NO_TRANSFORM = Uint8Array.from([
  0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00,
  0x00, 0x00, 0x00,
]);

type Segment = { marker: number; start: number; end: number };

// The marker segments before the scan, where decoders look for a color space.
function headerSegments(jpeg: Uint8Array) {
  const segments: Segment[] = [];
  let at = SOI_LENGTH;
  while (at + 4 <= jpeg.length && jpeg[at] === 0xff) {
    const marker = jpeg[at + 1];
    // Any marker may be preceded by 0xFF fill bytes (ISO 10918-1 B.1.1.2).
    if (marker === 0xff) {
      at += 1;
    } else if (marker === SOS) {
      break;
    } else {
      const end = at + 2 + ((jpeg[at + 2] << 8) | jpeg[at + 3]);
      segments.push({ marker, start: at, end });
      at = end;
    }
  }
  return segments;
}

const isSegment =
  (jpeg: Uint8Array, marker: number, identifier: string) =>
  (segment: Segment) =>
    segment.marker === marker &&
    [...identifier].every(
      (char, i) => jpeg[segment.start + 4 + i] === char.charCodeAt(0)
    );

// DICOM PS3.5 8.2.1: an RGB photometric describes the stored components, so
// only an Adobe transform may override it. Decoders read JFIF as YCbCr, which
// contradicts the label, so JFIF segments are dropped.
export function storedColorParts(jpeg: Uint8Array, photometric: string) {
  if (photometric !== 'RGB') return [jpeg];
  const segments = headerSegments(jpeg);
  const isJfif = isSegment(jpeg, APP0, 'JFIF\0');
  const kept = segments
    .filter((segment) => !isJfif(segment))
    .map(({ start, end }) => jpeg.subarray(start, end));
  const colorSpace = segments.some(isSegment(jpeg, APP14, 'Adobe'))
    ? []
    : [ADOBE_NO_TRANSFORM];
  const scanStart = segments.at(-1)?.end ?? SOI_LENGTH;
  return [
    jpeg.subarray(0, SOI_LENGTH),
    ...colorSpace,
    ...kept,
    jpeg.subarray(scanStart),
  ];
}
