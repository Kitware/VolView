import { describe, expect, it } from 'vitest';
import { readDicomHeader } from '../readDicomHeader';
import { IMPLICIT_VR_LITTLE_ENDIAN } from '../../metadata/dicomLayout';
import { pixelDataStart, syntheticSlice } from '@/tests/dicomSourceFixtures';
import {
  combine,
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
});
