import { readInstance, type Instance } from '../../instance/readInstance';
import type { DicomElement } from '../../metadata/dicomDataset';
import type { VolumeBufferConstructor } from '../../volume/pixelFormat';
import type { PixelDecoder, PlanOptions } from '../pixelDecoder';
import { fromBlob } from '../../source/byteSource';
import { concatBytes, stripPadding } from '../../utils';
import {
  nativePixelDicom,
  storedWordBytes,
  type DataElement,
  type NativePixelOptions,
} from '@/tests/nativePixelDicom';

/** The instance the runtime would read from these file bytes. */
export const instanceOf = (bytes: Uint8Array) =>
  readInstance(
    fromBlob(new Blob([bytes as Uint8Array<ArrayBuffer>])),
    new AbortController().signal
  );

/** An instance read from a synthesized file, as the runtime would read it. */
export async function pixelInstance(options: NativePixelOptions = {}) {
  const bytes = nativePixelDicom(options);
  return { bytes, instance: await instanceOf(bytes) };
}

export const DEFLATED = '1.2.840.10008.1.2.1.99';

/** A file whose data set, everything past the file meta information, is deflated. */
export async function deflatedFile(options: NativePixelOptions, trailing = 0) {
  const file = nativePixelDicom({ ...options, transferSyntaxUid: DEFLATED });
  const metaEnd = 144 + new DataView(file.buffer).getUint32(140, true);
  const deflated = new Blob([file.subarray(metaEnd) as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new CompressionStream('deflate-raw'));
  return concatBytes([
    file.subarray(0, metaEnd),
    new Uint8Array(await new Response(deflated).arrayBuffer()),
    new Uint8Array(trailing).fill(7),
  ]);
}

/** 16 bit words as the bytes a file of that byte order holds. */
export const wordBytes = (words: readonly number[], littleEndian = true) =>
  storedWordBytes(words, 16, littleEndian);

const PALETTE_DESCRIPTOR = 0x00281101;
export const PALETTE_DATA = 0x00281201;
export const SEGMENTED_PALETTE_DATA = 0x00281221;

/** A palette's elements: red, green and blue tables under one descriptor. */
export const paletteElements = (
  descriptor: readonly number[],
  tables: readonly Uint8Array[],
  dataTag = PALETTE_DATA
): DataElement[] =>
  tables.flatMap((table, channel) => [
    { tag: PALETTE_DESCRIPTOR + channel, vr: 'US', value: descriptor },
    { tag: dataTag + channel, vr: 'OW', value: table },
  ]);

/**
 * A Modality LUT Sequence of one item. `data` is LUT Data as the file holds
 * it: bytes for OW, numbers for US. An undefined descriptor or data leaves
 * the item without that element.
 */
export const modalityLutElement = (
  descriptor: readonly number[] | undefined,
  data: Uint8Array | readonly number[] | undefined
): DataElement => ({
  tag: 0x00283000,
  vr: 'SQ',
  value: [
    [
      ...(descriptor ? [{ tag: 0x00283002, vr: 'US', value: descriptor }] : []),
      ...(data
        ? [
            {
              tag: 0x00283006,
              vr: data instanceof Uint8Array ? 'OW' : 'US',
              value: data,
            },
          ]
        : []),
    ],
  ],
});

/** The units `decoder` plans for `instance`; a decline fails the test. */
export function plannedUnits(
  decoder: PixelDecoder,
  instance: Instance,
  Target: VolumeBufferConstructor,
  options?: PlanOptions
) {
  const units = decoder.plan(instance, Target, options);
  if ('declined' in units) throw new Error(units.declined);
  return units;
}

/** The same instance with its parsed header elements edited. */
export const withElements = (
  instance: Instance,
  edit: (elements: DicomElement[]) => DicomElement[]
): Instance => ({
  ...instance,
  dataset: { ...instance.dataset, elements: edit(instance.dataset.elements) },
});

/** The same instance with its Photometric Interpretation replaced, as parsed. */
export const withPhotometric = (instance: Instance, photometric: string) =>
  withElements(instance, (elements) =>
    elements.map((element) =>
      element.tag === '00280004'
        ? {
            ...element,
            values: {
              kind: 'text',
              values: [stripPadding(element.vr, photometric)],
            },
          }
        : element
    )
  );

/** The same instance with one numeric header value replaced. */
export const withNumber = (instance: Instance, tag: string, value: number) =>
  withElements(instance, (elements) =>
    elements.map((element) =>
      element.tag === tag
        ? { ...element, values: { kind: 'number', values: [value] } }
        : element
    )
  );
