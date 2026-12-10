import { describe, expect, it } from 'vitest';
import { defaultDecoderTable, planDecode } from '../decoderTable';
import { createNativeFrameDecoder } from '../nativeFrame';
import type { PixelDecoder } from '../pixelDecoder';
import { wholeInstanceDecoder } from '@/tests/dicomVolumeFixtures';
import { pixelInstance } from './pixelFixture';

const undecoded = (name: string) =>
  wholeInstanceDecoder(name, () => {
    throw new Error('not decoded in these tests');
  });
const codecs = {
  native: createNativeFrameDecoder(),
  deflated: undecoded('Deflated'),
  htj2k: undecoded('HTJ2K'),
  jpeg: undecoded('JPEG'),
  jpegLossless: undecoded('JPEG Lossless'),
  jpeg2000: undecoded('JPEG 2000'),
  jpegLs: undecoded('JPEG-LS'),
  rle: undecoded('RLE'),
};
const table = defaultDecoderTable(codecs);

const declining = (name: string, reason: string): PixelDecoder => ({
  name,
  plan: () => ({ declined: reason }),
});

describe('planDecode', () => {
  it('plans native units of whole frames for an uncompressed instance it reproduces', async () => {
    const { instance } = await pixelInstance({ frames: 3 });

    const plan = planDecode(table, instance, Uint16Array);

    expect('decoder' in plan && plan.decoder).toBe(codecs.native);
    expect('units' in plan && plan.units).toMatchObject([
      { firstFrame: 0, frames: 3 },
    ]);
  });

  it("hands the decoder a caller's plan options", async () => {
    const { instance } = await pixelInstance({ frames: 3 });

    const plan = planDecode(table, instance, Uint16Array, {
      framesPerUnit: 1,
    });

    expect('units' in plan && plan.units).toMatchObject([
      { firstFrame: 0, frames: 1 },
      { firstFrame: 1, frames: 1 },
      { firstFrame: 2, frames: 1 },
    ]);
  });

  it.each([
    ['RLE Lossless', '1.2.840.10008.1.2.5', codecs.rle],
    ['Deflated', '1.2.840.10008.1.2.1.99', codecs.deflated],
    ['JPEG Baseline', '1.2.840.10008.1.2.4.50', codecs.jpeg],
    ['JPEG Extended', '1.2.840.10008.1.2.4.51', codecs.jpeg],
    ['JPEG Lossless', '1.2.840.10008.1.2.4.57', codecs.jpegLossless],
    ['JPEG Lossless SV1', '1.2.840.10008.1.2.4.70', codecs.jpegLossless],
    ['JPEG-LS Lossless', '1.2.840.10008.1.2.4.80', codecs.jpegLs],
    ['JPEG-LS Near-Lossless', '1.2.840.10008.1.2.4.81', codecs.jpegLs],
    ['JPEG 2000 Lossless', '1.2.840.10008.1.2.4.90', codecs.jpeg2000],
    ['JPEG 2000', '1.2.840.10008.1.2.4.91', codecs.jpeg2000],
    ['HTJ2K Lossless', '1.2.840.10008.1.2.4.201', codecs.htj2k],
    ['HTJ2K RPCL Lossless', '1.2.840.10008.1.2.4.202', codecs.htj2k],
    ['HTJ2K', '1.2.840.10008.1.2.4.203', codecs.htj2k],
  ])(
    'hands %s to the one decoder of its syntax',
    async (_name, transferSyntaxUid, own) => {
      const { instance } = await pixelInstance();

      expect(
        planDecode(table, { ...instance, transferSyntaxUid }, Uint16Array)
      ).toMatchObject({ decoder: own });
    }
  );

  it.each([
    [
      'a known syntax without one',
      '1.2.840.10008.1.2.4.102',
      'Known transfer syntax MPEG-4 AVC/H.264 High Profile (1.2.840.10008.1.2.4.102)',
    ],
    [
      'another known syntax without one',
      '1.2.840.10008.1.2.4.112',
      'Known transfer syntax JPEG XL (1.2.840.10008.1.2.4.112)',
    ],
    ['an unlisted syntax', '1.2.3.4', 'Transfer syntax 1.2.3.4'],
    ['a missing syntax', undefined, 'Transfer syntax unknown'],
  ])('says %s has no decoder', async (_name, transferSyntaxUid, what) => {
    const { instance } = await pixelInstance();

    const plan = planDecode(
      table,
      { ...instance, transferSyntaxUid },
      Uint16Array
    );

    expect('error' in plan && plan.error.message).toBe(
      `${what} has no decoder`
    );
  });

  it('says why the decoder declined, not that the syntax has no decoder', async () => {
    const { instance } = await pixelInstance();
    const syntax = instance.transferSyntaxUid!;
    const picky = {
      ...table,
      byTransferSyntax: new Map([[syntax, declining('Picky', 'too big')]]),
    };

    const plan = planDecode(picky, instance, Uint16Array);

    expect('error' in plan && plan.error.message).toBe(
      'Known transfer syntax Explicit VR Little Endian (1.2.840.10008.1.2.1): Picky declined (too big)'
    );
  });
});
