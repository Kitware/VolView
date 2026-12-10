// Kept apart from dicomDataset.ts so that only code that parses headers
// loads dcmjs: the page reaches these through a dynamic import.
import { parseDicomElements } from './dcmjsParser';
import { buildDataset, everyElement, isPublic } from './dicomDataset';
import { readingNested } from './dicomLayout';

/**
 * Reads a header into a standards-shaped data set: every element before Pixel
 * Data keeps its tag, VR, value multiplicity and nested items. Nothing missing
 * is filled in.
 */
export const readDicomDataset = (bytes: Uint8Array) =>
  readingNested(() => buildDataset(parseDicomElements(bytes), everyElement));

/** The data set an instance carries: its public elements, at every depth. */
export const readPublicDataset = (bytes: Uint8Array) =>
  readingNested(() => buildDataset(parseDicomElements(bytes), isPublic));
