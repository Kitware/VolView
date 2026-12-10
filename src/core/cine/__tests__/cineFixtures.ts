import { datasetFromTags } from '@/tests/dicomDataset';
import {
  fromBlob,
  fromUrl,
  type ByteSource,
} from '@/src/dicom/core/source/byteSource';
import {
  SOP_CLASS_ULTRASOUND_MULTIFRAME,
  Tags,
} from '@/src/dicom/core/metadata/dicomTags';
import type {
  DicomDataset,
  DicomElement,
} from '@/src/dicom/core/metadata/dicomDataset';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { decodeNativeFramesJob } from '@/src/dicom/core/pixels/nativeFrame';
import type { CodecWorkerJob } from '@/src/dicom/core/pixels/codecFrames';
import type { CodecLane } from '@/src/dicom/core/runtime/codecDecoder';
import { useImageCacheStore } from '@/src/store/image-cache';
import { seatVolume } from '@/src/store/__tests__/datasetFixtures';
import {
  buildSyntheticCineDicom,
  encapsulatedPixelData,
  type SyntheticCineOptions,
} from '@/tests/specs/syntheticDicom';
import { instanceOf } from '@/src/dicom/core/pixels/__tests__/pixelFixture';
import DicomCineImage from '@/src/core/cine/DicomCineImage';

export const TS_EXPLICIT_VR_LE = '1.2.840.10008.1.2.1';
export const TS_JPEG_BASELINE = '1.2.840.10008.1.2.4.50';

/** Gray values as RGB, each in all three channels. */
export const grayRgb = (values: number[]) =>
  values.flatMap((value) => [value, value, value]);

/** A two-frame 2x2 native grayscale clip, keyed 'gggg|eeee'. */
const CINE_TAGS: Record<string, string> = {
  [Tags.SOPClassUID]: SOP_CLASS_ULTRASOUND_MULTIFRAME,
  [Tags.SOPInstanceUID]: 'cine-sop',
  [Tags.NumberOfFrames]: '2',
  [Tags.Rows]: '2',
  [Tags.Columns]: '2',
  [Tags.SamplesPerPixel]: '1',
  [Tags.BitsAllocated]: '8',
  [Tags.BitsStored]: '8',
  [Tags.PixelRepresentation]: '0',
  [Tags.PhotometricInterpretation]: 'MONOCHROME2',
  [Tags.Modality]: 'US',
  [Tags.PatientID]: 'patient-1',
  [Tags.PatientName]: 'Test Patient',
  [Tags.StudyID]: 'study-1',
  [Tags.StudyInstanceUID]: 'study-uid',
  [Tags.SeriesInstanceUID]: 'series-uid',
  [Tags.SeriesNumber]: '1',
  [Tags.SeriesDescription]: 'Cine',
};

type CineInstanceOptions = {
  transferSyntaxUid?: string;
  /** The Pixel Data value; the source holds nothing else. */
  pixels?: Uint8Array;
  /** Elements added after the tags, such as sequences. */
  elements?: DicomDataset['elements'];
};

/**
 * A clip header as `readInstance` returns it from a Part 10 file whose Pixel
 * Data value is the whole source.
 */
export const cineInstance = (
  tags: Record<string, string> = {},
  {
    transferSyntaxUid = TS_EXPLICIT_VR_LE,
    pixels = Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80]),
    elements = [],
  }: CineInstanceOptions = {}
): Instance => {
  const dataset = datasetFromTags(Object.entries({ ...CINE_TAGS, ...tags }));
  return Object.freeze({
    source: fromBlob(new Blob([pixels as BlobPart])),
    dataset: { ...dataset, elements: [...dataset.elements, ...elements] },
    layout: { preamble: true, fileMeta: true } as const,
    transferSyntaxUid,
    pixelData: {
      offset: 0,
      valueOffset: 0,
      length:
        transferSyntaxUid === TS_JPEG_BASELINE ? undefined : pixels.length,
      vr: 'OB',
    },
  });
};

/** The pixels `offlineOnce` and `answeredClip` read once a read succeeds. */
const RETRIED_PIXELS = Uint8Array.from([9, 9, 9, 9, 8, 8, 8, 8]);

/** The first frame of `RETRIED_PIXELS` as RGB. */
export const RETRIED_FIRST_FRAME = grayRgb([9, 9, 9, 9]);

/** A clip whose first pixel read fails and whose later reads succeed. */
export const offlineOnce = () => {
  const pixels = fromBlob(new Blob([RETRIED_PIXELS]));
  let reads = 0;
  const source: ByteSource = {
    read: (signal, range) => {
      reads += 1;
      if (reads === 1)
        return new ReadableStream({
          start: (controller) => controller.error(new Error('offline')),
        });
      return pixels.read(signal, range);
    },
  };
  return { ...cineInstance(), source };
};

/**
 * A clip read over HTTP, whose server answers request `request`, the first
 * being 1, with `answer`, or else with its frames whole.
 */
export const answeredClip = (
  answer: (request: number) => Promise<Response> | undefined
) => {
  let requests = 0;
  const fetchFn = async () => {
    requests += 1;
    return (await answer(requests)) ?? new Response(RETRIED_PIXELS);
  };
  const source = fromUrl('https://example.test/cine.dcm', { fetch: fetchFn });
  return { instance: { ...cineInstance(), source }, requests: () => requests };
};

/**
 * Codec lanes standing in for workers. Native jobs decode in place; a
 * codestream decodes to a frame every sample of which is its third byte, and
 * fails when that byte is 0. While `held`, jobs wait for `release`.
 */
export function fakeCodecLanes({ held = false } = {}) {
  const jobs: CodecWorkerJob[] = [];
  /** The first frame of each codestream job, in the order they ran. */
  const firstFrames: number[] = [];
  const resets: unknown[] = [];
  let release = () => {};
  const open = held
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  const decode = (job: CodecWorkerJob) => {
    if (job.codec === 'native') return decodeNativeFramesJob(job);
    if (job.codec === 'deflated') throw new Error('No deflate here');
    const { columns, rows, components } = job.shape;
    if (job.frames.some((frame) => frame[2] === 0))
      throw new Error('Not a codestream');
    return {
      data: Uint8Array.from(
        job.frames.flatMap((frame) =>
          Array<number>(columns * rows * components).fill(frame[2])
        )
      ),
      size: [columns, rows, job.frames.length] as const,
      components,
    };
  };
  const createLane = (): CodecLane => ({
    run: async (job) => {
      jobs.push(job);
      if ('firstFrame' in job) firstFrames.push(job.firstFrame);
      await open;
      return decode(job);
    },
    reset: (reason) => resets.push(reason),
  });
  return { jobs, firstFrames, resets, createLane, release: () => release() };
}

const element = (
  tag: number,
  vr: string,
  values: DicomElement['values']
): DicomElement => ({
  tag: tag.toString(16).padStart(8, '0').toUpperCase() as DicomElement['tag'],
  group: tag >>> 16,
  element: tag & 0xffff,
  vr,
  values,
});

/** Red, green and blue palette tables of 16 bit entries, as a reader gives them. */
export const paletteTables = (tables: readonly (readonly number[])[]) =>
  tables.flatMap((entries, channel) => [
    element(0x00281101 + channel, 'US', {
      kind: 'number',
      values: [entries.length, 0, 16],
    }),
    element(0x00281201 + channel, 'OW', {
      kind: 'bytes',
      values: [new Uint8Array(Uint16Array.from(entries).buffer)],
    }),
  ]);

/** A JPEG Baseline codestream whose third byte is `value`. */
export const codestream = (value: number, length = 4) =>
  Uint8Array.from({ length }, (_, index) =>
    index === 0 ? 0xff : index === 1 ? 0xd8 : value
  );

/** A JPEG Baseline clip of one-fragment frames, as `cineInstance` builds one. */
export const jpegClip = (
  frames: readonly Uint8Array[],
  tags: Record<string, string> = {}
) =>
  cineInstance(
    { [Tags.NumberOfFrames]: String(frames.length), ...tags },
    {
      transferSyntaxUid: TS_JPEG_BASELINE,
      pixels: encapsulatedPixelData({
        frames: frames.map((frame) => [frame]),
      }),
    }
  );

/**
 * Seats a volume the real `isCineImage` reports as cine. Requires an active
 * pinia.
 */
export const markCine = (imageID: string) =>
  seatVolume(imageID, { kind: 'cine' });

/**
 * Seats a real two-frame clip under `imageID`, both in the DICOM store (so
 * `isCineImage` says yes) and in the image cache (so `getCineImage` hands the
 * clip back). Requires an active pinia.
 */
export const seatCineImage = (
  imageID: string,
  tags: Record<string, string> = {}
) => {
  markCine(imageID);
  const image = new DicomCineImage(cineInstance(tags));
  useImageCacheStore().addProgressiveImage(image, { id: imageID });
  return image;
};

/** A synthetic Part 10 clip, with fixed UIDs. */
export const syntheticClipBytes = (options: Partial<SyntheticCineOptions>) =>
  buildSyntheticCineDicom({
    studyUid: '1.2.3',
    seriesUid: '1.2.3.4',
    sopUid: '1.2.3.4.5',
    ...options,
  });

/** A synthetic Part 10 clip as `readInstance` reads it. */
export const readClip = (options: Partial<SyntheticCineOptions>) =>
  instanceOf(syntheticClipBytes(options));
