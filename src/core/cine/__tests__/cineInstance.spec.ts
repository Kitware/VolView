import { describe, expect, it } from 'vitest';
import {
  SOP_CLASS_ULTRASOUND_MULTIFRAME_RETIRED,
  Tags,
} from '@/src/dicom/core/metadata/dicomTags';
import { isCineInstance, readCineHeader } from '../cineInstance';
import { cineInstance, readClip, TS_JPEG_BASELINE } from './cineFixtures';

const TS_JPEG_EXTENDED = '1.2.840.10008.1.2.4.51';
const TS_RLE = '1.2.840.10008.1.2.5';
const TS_EXPLICIT_VR_BE = '1.2.840.10008.1.2.2';

const PHOTOMETRICS = [
  'MONOCHROME1',
  'MONOCHROME2',
  'PALETTE COLOR',
  'RGB',
  'YBR_FULL',
  'YBR_FULL_422',
];

const accepted = (tags: Record<string, string>, transferSyntaxUid?: string) =>
  isCineInstance(cineInstance(tags, { transferSyntaxUid }));

describe('isCineInstance', () => {
  it('accepts current and retired ultrasound multi-frame SOP classes', () => {
    expect(accepted({})).toBe(true);
    expect(
      accepted({ [Tags.SOPClassUID]: SOP_CLASS_ULTRASOUND_MULTIFRAME_RETIRED })
    ).toBe(true);
  });

  it('rejects other SOP classes and single frames', () => {
    expect(accepted({ [Tags.SOPClassUID]: '1.2.840.10008.5.1.4.1.1.2' })).toBe(
      false
    );
    expect(accepted({ [Tags.NumberOfFrames]: '1' })).toBe(false);
  });

  it('accepts any photometric interpretation and sample depth', () => {
    expect(
      PHOTOMETRICS.filter((photometric) =>
        accepted({
          [Tags.PhotometricInterpretation]: photometric,
          [Tags.BitsAllocated]: '16',
        })
      )
    ).toEqual(PHOTOMETRICS);
  });

  it('accepts any transfer syntax', () => {
    expect(
      [TS_JPEG_BASELINE, TS_JPEG_EXTENDED, TS_RLE, TS_EXPLICIT_VR_BE].map(
        (syntax) => accepted({}, syntax)
      )
    ).toEqual([true, true, true, true]);
  });

  it('accepts a header without a Part 10 preamble or without Pixel Data', () => {
    const clip = cineInstance();
    expect(
      isCineInstance({ ...clip, layout: { preamble: false, fileMeta: false } })
    ).toBe(true);
    expect(isCineInstance({ ...clip, pixelData: undefined })).toBe(true);
  });
});

describe('readCineHeader', () => {
  it('reads a Part 10 clip header without reading its pixels', async () => {
    const instance = await readClip({
      numberOfFrames: 5,
      rows: 4,
      cols: 3,
    });

    expect(isCineInstance(instance)).toBe(true);
    expect(readCineHeader(instance)).toEqual({
      rows: 4,
      cols: 3,
      numberOfFrames: 5,
      frameTimeMs: undefined,
    });
  });

  const frameTime = (tags: Record<string, string>) =>
    readCineHeader(cineInstance(tags)).frameTimeMs;

  it('reads frame time', () => {
    expect(frameTime({ [Tags.FrameTime]: '33.3' })).toBe(33.3);
  });

  it('takes the mean increment of a Frame Time Vector without Frame Time', () => {
    expect(frameTime({ [Tags.FrameTimeVector]: '0\\30\\40\\50' })).toBe(40);
  });

  it('takes one over a frame rate without a frame time', () => {
    expect(frameTime({ [Tags.RecommendedDisplayFrameRate]: '25' })).toBe(40);
    expect(frameTime({ [Tags.CineRate]: '50' })).toBe(20);
  });

  it('prefers Frame Time, then Frame Time Vector, then Recommended Display Frame Rate, then Cine Rate', () => {
    const all = {
      [Tags.FrameTime]: '10',
      [Tags.FrameTimeVector]: '0\\20\\20',
      [Tags.RecommendedDisplayFrameRate]: '25',
      [Tags.CineRate]: '50',
    };
    const without = (...tags: string[]) =>
      Object.fromEntries(
        Object.entries(all).filter(([tag]) => !tags.includes(tag))
      );

    expect(frameTime(all)).toBe(10);
    expect(frameTime(without(Tags.FrameTime))).toBe(20);
    expect(frameTime(without(Tags.FrameTime, Tags.FrameTimeVector))).toBe(40);
    expect(
      frameTime(
        without(
          Tags.FrameTime,
          Tags.FrameTimeVector,
          Tags.RecommendedDisplayFrameRate
        )
      )
    ).toBe(20);
  });

  it('passes over values that cannot time playback', () => {
    expect(
      frameTime({
        [Tags.FrameTime]: '0',
        [Tags.FrameTimeVector]: '0\\x\\30',
        [Tags.RecommendedDisplayFrameRate]: '-5',
        [Tags.CineRate]: '20',
      })
    ).toBe(50);
    expect(frameTime({ [Tags.FrameTimeVector]: '0' })).toBeUndefined();
    expect(frameTime({})).toBeUndefined();
  });
});
