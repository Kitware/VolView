import { describe, expect, it } from 'vitest';
import { readDicomHeader } from '../readDicomHeader';
import { createDicomParser, type DataElement } from '../dicomParser';
import {
  EXPLICIT_VR_LITTLE_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
} from '../../metadata/dicomLayout';
import { pixelDataStart, syntheticSlice } from '@/tests/dicomSourceFixtures';
import { deeplyNested } from './deepNesting';
import {
  combine,
  elementHeader,
  part10File,
  rawElement,
  toImplicitVr,
  undefinedLengthItem,
  undefinedLengthSequence,
} from '@/tests/specs/syntheticDicom';

/** An enhanced header whose per-frame items only a walk can step over. */
const enhancedHeader = (frames: number) =>
  syntheticSlice({
    extraElements: [
      undefinedLengthSequence(
        0x5200,
        0x9230,
        combine(
          ...Array.from({ length: frames }, () =>
            undefinedLengthItem(
              rawElement(0x0018, 0x9073, 'FD', new Uint8Array(8))
            )
          )
        )
      ),
    ],
  });

const oneChunk = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(bytes);
      controller.close();
    },
  });

describe('readDicomHeader', () => {
  it('lets a waiting task run while it walks a long header', async () => {
    const bytes = enhancedHeader(8000);
    const order: string[] = [];
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      order.push('task');
      port1.close();
    };
    port2.postMessage(undefined);

    const { pixelData } = await readDicomHeader(oneChunk(bytes));
    order.push('header');

    expect(order).toEqual(['task', 'header']);
    expect(pixelData?.offset).toBe(pixelDataStart(bytes));
  });

  it('reads a header whose Modality holds a megabyte run of inner spaces', async () => {
    const modality = `C${' '.repeat(2 ** 20)}T`;
    const bytes = part10File(
      '1.2.840.10008.5.1.4.1.1.7',
      '1.2.826.0.1.3680043.10.998.4',
      IMPLICIT_VR_LITTLE_ENDIAN,
      toImplicitVr(
        combine(
          rawElement(0x0008, 0x0060, 'UT', new TextEncoder().encode(modality)),
          rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(2))
        )
      )
    );

    const { pixelData } = await readDicomHeader(oneChunk(bytes));

    expect(pixelData?.offset).toBe(pixelDataStart(bytes));
  });

  const explicitFile = (...elements: Uint8Array[]) =>
    part10File(
      '1.2.840.10008.5.1.4.1.1.7',
      '1.2.826.0.1.3680043.10.998.5',
      EXPLICIT_VR_LITTLE_ENDIAN,
      combine(...elements, rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(2)))
    );

  it('names sequences nested too deeply to read', async () => {
    await expect(
      readDicomHeader(oneChunk(deeplyNested(20000)))
    ).rejects.toThrow('Sequences are nested too deeply to read');
  });

  it('names the element and VR of a value of undefined length its VR cannot have', async () => {
    const bytes = explicitFile(
      elementHeader(0x0008, 0x0119, 'UC', 0xffffffff),
      new Uint8Array(8)
    );

    await expect(readDicomHeader(oneChunk(bytes))).rejects.toThrow(
      'Element (0008,0119) has VR UC and an undefined length, which only SQ, UN, OB and OW may have'
    );
  });

  it('names an element found where a sequence item should be with four hex digits', async () => {
    const bytes = explicitFile(
      elementHeader(0x0008, 0x1140, 'SQ', 0xffffffff),
      rawElement(0x0201, 0x0403, 'LO', new Uint8Array(2))
    );

    await expect(readDicomHeader(oneChunk(bytes))).rejects.toThrow(
      'Expected a sequence item, found (0201,0403)'
    );
  });
});

describe('createDicomParser', () => {
  it('gives only the values it is asked to keep, stepping over the rest', () => {
    const bytes = part10File(
      '1.2.840.10008.5.1.4.1.1.7',
      '1.2.826.0.1.3680043.10.998.6',
      EXPLICIT_VR_LITTLE_ENDIAN,
      combine(
        rawElement(0x0008, 0x0060, 'CS', new TextEncoder().encode('OT')),
        rawElement(0x0009, 0x1001, 'OB', new Uint8Array(1000)),
        rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(2))
      )
    );
    const elements: DataElement[] = [];
    const parse = createDicomParser({
      stopAtElement: (group) => group === 0x7fe0,
      keepsValue: (group, element) => group === 0x0008 && element === 0x0060,
      onDataElement: (element) => elements.push(element),
    });

    expect(parse(bytes)).toMatchObject({
      done: true,
      value: { position: pixelDataStart(bytes) },
    });
    const valueOf = (group: number, element: number) =>
      elements.find((el) => el.group === group && el.element === element)?.data;
    expect(valueOf(0x0008, 0x0060)).toEqual(new TextEncoder().encode('OT'));
    expect(valueOf(0x0009, 0x1001)).toBeUndefined();
    expect(elements.find((el) => el.group === 0x0009)?.length).toBe(1000);
  });
});
