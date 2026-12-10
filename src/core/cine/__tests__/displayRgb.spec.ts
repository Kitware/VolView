import { describe, expect, it } from 'vitest';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { DecodedPixels } from '@/src/dicom/core/pixels/pixelDecoder';
import { asDisplayRgb, clipDisplay, type ClipDisplay } from '../displayRgb';
import { cineInstance, grayRgb, paletteTables } from './cineFixtures';

const gray = (
  values: number[],
  Type: new (values: number[]) => DecodedPixels['data'] = Uint8Array
): DecodedPixels => ({
  data: new Type(values),
  size: [values.length, 1, 1],
  components: 1,
});

const shown = (
  pixels: DecodedPixels,
  display: Partial<ClipDisplay>,
  frame = 0
) =>
  Array.from(
    asDisplayRgb(pixels, frame, {
      range: { min: 0, max: 255 },
      inverted: false,
      colorShift: 0,
      ...display,
    })
  );

const PALETTE = paletteTables([
  [0, 0xffff],
  [0, 0xffff],
  [0, 0xffff],
]);

describe('clipDisplay', () => {
  it('shows 8 bit unsigned samples as they are', () => {
    expect(clipDisplay(cineInstance())).toEqual({
      range: { min: 0, max: 255 },
      inverted: false,
      colorShift: 0,
    });
  });

  it('takes the gray range from Bits Stored, Pixel Representation and the rescale', () => {
    const display = clipDisplay(
      cineInstance({
        [Tags.BitsAllocated]: '16',
        [Tags.BitsStored]: '12',
        [Tags.HighBit]: '11',
        [Tags.PixelRepresentation]: '1',
        [Tags.RescaleSlope]: '2',
        [Tags.RescaleIntercept]: '10',
      })
    );

    expect(display.range).toEqual({ min: -4086, max: 4104 });
  });

  it('inverts MONOCHROME1', () => {
    expect(
      clipDisplay(
        cineInstance({ [Tags.PhotometricInterpretation]: 'MONOCHROME1' })
      ).inverted
    ).toBe(true);
  });

  it('drops the low byte of 16 bit palette entries and keeps 8 bit ones', () => {
    const sixteen = cineInstance(
      {
        [Tags.PhotometricInterpretation]: 'PALETTE COLOR',
        [Tags.BitsAllocated]: '16',
        [Tags.BitsStored]: '16',
      },
      { elements: PALETTE }
    );
    const eight = cineInstance(
      { [Tags.PhotometricInterpretation]: 'PALETTE COLOR' },
      { elements: PALETTE }
    );

    expect(clipDisplay(sixteen).colorShift).toBe(8);
    expect(clipDisplay(eight).colorShift).toBe(0);
  });

  it('shows samples of a header without Bits Stored as bytes', () => {
    expect(clipDisplay(cineInstance({ [Tags.BitsStored]: '' })).range).toEqual({
      min: 0,
      max: 255,
    });
  });
});

describe('asDisplayRgb', () => {
  it('fills all three channels with an 8 bit gray sample', () => {
    expect(shown(gray([0, 17, 255]), {})).toEqual(grayRgb([0, 17, 255]));
  });

  it("maps the display's range onto 0 to 255, clamping values outside it", () => {
    const pixels = gray([-100, 0, 1000, 4095, 5000], Int16Array);

    expect(shown(pixels, { range: { min: 0, max: 4095 } })).toEqual(
      grayRgb([0, 0, 62, 255, 255])
    );
  });

  it.each([Int8Array, Float32Array])(
    'maps %o samples onto the range as integers are',
    (Type) => {
      expect(
        shown(gray([-128, -1, 0, 127], Type), {
          range: { min: -128, max: 127 },
        })
      ).toEqual(grayRgb([0, 127, 128, 255]));
    }
  );

  it('shows the lowest value white for MONOCHROME1', () => {
    expect(
      shown(gray([0, 1000, 4095], Uint16Array), {
        range: { min: 0, max: 4095 },
        inverted: true,
      })
    ).toEqual(grayRgb([255, 193, 0]));
  });

  it('copies 8 bit color samples', () => {
    const pixels: DecodedPixels = {
      data: Uint8Array.from([1, 2, 3, 4, 5, 6]),
      size: [2, 1, 1],
      components: 3,
    };

    expect(shown(pixels, {})).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('keeps the high byte of 16 bit color samples', () => {
    const pixels: DecodedPixels = {
      data: Uint16Array.from([0x1234, 0xff00, 0x00ff]),
      size: [1, 1, 1],
      components: 3,
    };

    expect(shown(pixels, { colorShift: 8 })).toEqual([0x12, 0xff, 0x00]);
  });

  it('reads the frame it is asked for', () => {
    const pixels: DecodedPixels = {
      data: Uint8Array.from([1, 2, 3, 4]),
      size: [2, 1, 2],
      components: 1,
    };

    expect(shown(pixels, {}, 1)).toEqual(grayRgb([3, 4]));
  });

  it('refuses samples it cannot show', () => {
    const pixels: DecodedPixels = {
      data: new Uint8Array(2),
      size: [1, 1, 1],
      components: 2,
    };

    expect(() => shown(pixels, {})).toThrow('Cannot show pixels of 2 samples');
  });
});
