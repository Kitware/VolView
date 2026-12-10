import { describe, expect, it } from 'vitest';
import type { FrameCodec } from '../codecFrames';
import { jpeg2000FrameCodec, jpeg2000StatedShape } from '../jpeg2000Frame';

const FIRST_SSIZ = 42;

/** SOC and a SIZ segment as far as the first component's Ssiz. */
function mainHeader(ssiz: number, components = 1) {
  const frame = new Uint8Array(FIRST_SSIZ + 1);
  frame.set([0xff, 0x4f, 0xff, 0x51]);
  frame[FIRST_SSIZ - 1] = components;
  frame[FIRST_SSIZ] = ssiz;
  return frame;
}

/** A codec that returns `bytes` as one row of samples and keeps each frame. */
function stubCodec(bytes: number[], bytesPerSample: number) {
  const frames: Uint8Array[] = [];
  const decode: FrameCodec = (frame) => {
    frames.push(frame);
    return {
      shape: {
        columns: bytes.length / bytesPerSample,
        rows: 1,
        components: 1,
        bytesPerSample,
      },
      precision: 8,
      samples: Uint8Array.from(bytes),
    };
  };
  return { decode, frames };
}

describe('jpeg2000FrameCodec', () => {
  it.each([
    ['8 bit samples', 0x87, 1, [0, 127, 128, 255], [-128, -1, 0, 127]],
    ['6 bit samples', 0x85, 1, [0, 31, 32, 63], [-32, -1, 0, 31]],
    ['8 bit samples in 16 bit words', 0x87, 2, [0, 0, 255, 0], [-128, 127]],
  ])(
    'decodes signed %s as unsigned and shifts them back',
    (_name, ssiz, bytesPerSample, unsigned, signed) => {
      const frame = mainHeader(ssiz);
      const { decode, frames } = stubCodec(unsigned, bytesPerSample);

      const { samples } = jpeg2000FrameCodec(decode)(frame);

      expect(frames[0][FIRST_SSIZ]).toBe(ssiz & 0x7f);
      expect(frame[FIRST_SSIZ]).toBe(ssiz);
      const values =
        bytesPerSample === 1
          ? new Int8Array(samples.buffer)
          : new Int16Array(samples.buffer);
      expect(Array.from(values)).toEqual(signed);
    }
  );

  it.each([
    ['an unsigned component', mainHeader(0x07)],
    ['a signed component of 12 bits', mainHeader(0x8b)],
    ['three components', mainHeader(0x87, 3)],
    ['a stream that does not start with SOC and SIZ', new Uint8Array(64)],
  ])('leaves %s to the codec', (_name, frame) => {
    const { decode, frames } = stubCodec([0, 255], 1);

    const { samples } = jpeg2000FrameCodec(decode)(frame);

    expect(frames).toEqual([frame]);
    expect(Array.from(samples)).toEqual([0, 255]);
  });
});

describe('jpeg2000StatedShape', () => {
  it('reads the image size SIZ states, less its offset on the reference grid', () => {
    const frame = mainHeader(0x07, 3);
    const view = new DataView(frame.buffer);
    view.setUint32(8, 16005);
    view.setUint32(12, 307);
    view.setUint32(16, 5);
    view.setUint32(20, 7);

    expect(jpeg2000StatedShape(frame)).toEqual({
      columns: 16000,
      rows: 300,
      components: 3,
    });
  });

  it.each([
    ['a stream that does not start with SOC and SIZ', new Uint8Array(64)],
    ['a SIZ segment cut short', mainHeader(0x07).subarray(0, 30)],
  ])('reads nothing from %s', (_name, frame) => {
    expect(jpeg2000StatedShape(frame)).toBeUndefined();
  });
});
