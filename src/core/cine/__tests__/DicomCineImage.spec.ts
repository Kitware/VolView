import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ByteSource } from '@/src/dicom/core/source/byteSource';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import {
  createDicomRuntime,
  type DicomRuntime,
} from '@/src/dicom/core/runtime/createDicomRuntime';
import type { PixelDecoder } from '@/src/dicom/core/pixels/pixelDecoder';
import type { CodecLane } from '@/src/dicom/core/runtime/codecDecoder';
import { WorkerFailure } from '@/src/dicom/core/runtime/comlinkLane';
import { ultrasoundRegionSequence } from '@/tests/dicomDataset';
import { instanceOf } from '@/src/dicom/core/pixels/__tests__/pixelFixture';
import { concatBytes } from '@/src/dicom/core/utils';
import DicomCineImage, {
  type DicomCineImageOptions,
  MOST_CLIP_FRAMES,
} from '../DicomCineImage';
import {
  answeredClip,
  cineInstance,
  codestream,
  fakeCodecLanes,
  grayRgb,
  jpegClip,
  offlineOnce,
  paletteTables,
  readClip,
  RETRIED_FIRST_FRAME,
  syntheticClipBytes,
  TS_EXPLICIT_VR_LE,
  TS_JPEG_BASELINE,
} from './cineFixtures';
import { hangingSource } from '@/tests/byteSourceFixtures';

const runtimes: DicomRuntime[] = [];
afterEach(() => runtimes.splice(0).forEach((runtime) => runtime.dispose()));

type Lanes = Pick<ReturnType<typeof fakeCodecLanes>, 'createLane'>;

/** The real decoders, on codec lanes that stand in for workers. */
const runtimeOn = (lanes: Lanes = fakeCodecLanes()) => {
  const runtime = createDicomRuntime({}, lanes.createLane);
  runtimes.push(runtime);
  return runtime;
};

const clipOf = (
  instance: Instance,
  options: DicomCineImageOptions = {},
  lanes?: Lanes
) => new DicomCineImage(instance, { runtime: runtimeOn(lanes), ...options });

const spacingOf = (image: DicomCineImage) =>
  Array.from(image.getVtkImageData().getSpacing());

/** Starts loading and settles with the first error or completion. */
const load = (image: DicomCineImage) => {
  const errors: Error[] = [];
  const settled = new Promise<void>((resolve) => {
    image.addEventListener('error', (error) => {
      errors.push(error);
      resolve();
    });
    image.addEventListener('status', (status) => {
      if (status === 'complete') resolve();
    });
  });
  image.startLoad();
  return settled.then(() => errors);
};

const scalarsOf = (image: DicomCineImage) =>
  Array.from(image.getVtkImageData().getPointData().getScalars().getData());

const rgbOf = async (image: DicomCineImage, frame: number) =>
  Array.from((await image.getFrame(frame)).rgb);

const errorsOf = (image: DicomCineImage) => {
  const errors: string[] = [];
  image.addEventListener('error', ({ message }) => errors.push(message));
  return errors;
};

const filled = (value: number, pixels = 4) => Array(pixels * 3).fill(value);

/** The first frame of `cineInstance()` as RGB. */
const CINE_FIRST_FRAME = grayRgb([10, 20, 30, 40]);

/** A clip whose pixel reads never end, and the signal of each read. */
const unendingClip = () => {
  const { source, reads } = hangingSource();
  return { instance: { ...cineInstance(), source }, reads };
};

/** `instance`, its every read recorded in `reads` as `name`. */
const recording = (
  instance: Instance,
  name: string,
  reads: string[]
): Instance => ({
  ...instance,
  source: {
    read: (signal, range) => {
      reads.push(name);
      return instance.source.read(signal, range);
    },
  },
});

/** A source whose read stays open until the test fails it or fills it. */
const heldSource = (pixels: Uint8Array) => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const source: ByteSource = {
    read: () =>
      new ReadableStream({
        start: (opened) => {
          controller = opened;
        },
      }),
  };
  return {
    source,
    fail: (error: Error) => controller?.error(error),
    fill: () => {
      controller?.enqueue(pixels);
      controller?.close();
    },
  };
};

describe('DicomCineImage spacing', () => {
  it('uses the first spatial 2D ultrasound region instead of the first region overall', () => {
    const image = clipOf(
      cineInstance(
        { [Tags.PixelSpacing]: '1.8\\0.45' },
        {
          elements: [
            ultrasoundRegionSequence([
              { deltaX: '10', deltaY: '10', unitsX: '1', unitsY: '3' },
              { deltaX: '-0.05', deltaY: '0.125', unitsX: '3', unitsY: '3' },
            ]),
          ],
        }
      )
    );

    expect(spacingOf(image)).toEqual([0.5, 1.25, 1]);
    image.dispose();
  });

  it('falls back to DICOM PixelSpacing in VTK axis order when no spatial ultrasound region is available', () => {
    const image = clipOf(cineInstance({ [Tags.PixelSpacing]: '1.8\\0.45' }));

    expect(spacingOf(image)).toEqual([0.45, 1.8, 1]);
    image.dispose();
  });

  it('reads a single Pixel Spacing value as square pixels', () => {
    const image = clipOf(cineInstance({ [Tags.PixelSpacing]: '0.45' }));

    expect(spacingOf(image)).toEqual([0.45, 0.45, 1]);
    image.dispose();
  });
});

describe('DicomCineImage loading', () => {
  it('shows the first frame of a Part 10 clip once loading starts', async () => {
    const image = clipOf(
      await readClip({ numberOfFrames: 3, rows: 2, cols: 3 })
    );

    expect(await load(image)).toEqual([]);
    expect(image.getVtkImageData().getDimensions()).toEqual([3, 2, 1]);
    // The synthetic clip's samples count up from zero; gray replicates to RGB.
    expect(scalarsOf(image)).toEqual(grayRgb([0, 1, 2, 3, 4, 5]));
    expect(image.getStatus()).toBe('complete');
    image.dispose();
  });

  it.each([
    {
      photometric: 'YBR_FULL',
      planar: '0',
      stored: [100, 128, 128, 76, 85, 255, 0, 128, 128, 255, 128, 128],
      rgb: [100, 100, 100, 254, 0, 0, 0, 0, 0, 255, 255, 255],
    },
    {
      photometric: 'RGB',
      planar: '1',
      stored: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      rgb: [1, 5, 9, 2, 6, 10, 3, 7, 11, 4, 8, 12],
    },
  ])(
    'shows the first frame of a native $photometric clip with planar configuration $planar as RGB',
    async ({ photometric, planar, stored, rgb }) => {
      const image = clipOf(
        cineInstance(
          {
            [Tags.SamplesPerPixel]: '3',
            [Tags.PhotometricInterpretation]: photometric,
            [Tags.PlanarConfiguration]: planar,
          },
          { pixels: Uint8Array.from([...stored, ...stored]) }
        )
      );

      expect(await load(image)).toEqual([]);
      expect(scalarsOf(image)).toEqual(rgb);
      image.dispose();
    }
  );

  it('shows a MONOCHROME1 clip inverted over the range its header gives', async () => {
    const words = [0, 4095, 1000, 3000, 0, 0, 0, 0];
    const image = clipOf(
      cineInstance(
        {
          [Tags.PhotometricInterpretation]: 'MONOCHROME1',
          [Tags.BitsAllocated]: '16',
          [Tags.BitsStored]: '12',
          [Tags.HighBit]: '11',
        },
        { pixels: new Uint8Array(Uint16Array.from(words).buffer) }
      )
    );

    expect(await load(image)).toEqual([]);
    expect(scalarsOf(image)).toEqual(grayRgb([255, 0, 193, 68]));
    image.dispose();
  });

  it('shows a palette clip in the high bytes of its 16 bit colors', async () => {
    const indexes = [0, 1, 1, 0, 0, 0, 0, 0];
    const image = clipOf(
      cineInstance(
        {
          [Tags.PhotometricInterpretation]: 'PALETTE COLOR',
          [Tags.BitsAllocated]: '16',
          [Tags.BitsStored]: '16',
          [Tags.HighBit]: '15',
        },
        {
          pixels: new Uint8Array(Uint16Array.from(indexes).buffer),
          elements: paletteTables([
            [0x0000, 0xffff],
            [0x8000, 0x1234],
            [0x00ff, 0xff00],
          ]),
        }
      )
    );

    expect(await load(image)).toEqual([]);
    const zero = [0x00, 0x80, 0x00];
    const one = [0xff, 0x12, 0xff];
    expect(scalarsOf(image)).toEqual([...zero, ...one, ...one, ...zero]);
    image.dispose();
  });

  it('reports pixel data it cannot cut into frames as one load error', async () => {
    const image = clipOf(
      cineInstance(
        {},
        {
          transferSyntaxUid: TS_JPEG_BASELINE,
          pixels: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
        }
      )
    );

    const errors = await load(image);

    expect(errors.map(({ message }) => message)).toEqual([
      expect.stringMatching(/Malformed encapsulated Pixel Data/),
    ]);
    expect(image.isLoading()).toBe(false);
    expect(image.getStatus()).toBe('incomplete');
    image.dispose();
  });

  it('plays the frames Pixel Data holds when it ends before the last', async () => {
    const image = clipOf(
      cineInstance({}, { pixels: Uint8Array.from([5, 6, 7, 8]) })
    );
    const errors = errorsOf(image);

    expect(await load(image)).toEqual([]);
    expect(scalarsOf(image)).toEqual(grayRgb([5, 6, 7, 8]));
    await expect(image.getFrame(1)).rejects.toThrow(
      /^File cine-sop, frame 2 could not be decoded: /
    );
    expect(errors).toHaveLength(1);
    image.dispose();
  });

  it.each([
    [
      'native',
      () =>
        cineInstance(
          { [Tags.NumberOfFrames]: '20' },
          { pixels: Uint8Array.from([5, 6, 7, 8]) }
        ),
      /^File cine-sop, frames 2 to 20 could not be decoded: /,
    ],
    [
      'encapsulated',
      () =>
        jpegClip([codestream(1), codestream(2)], {
          [Tags.NumberOfFrames]: '20',
        }),
      /^File cine-sop, frame 3 could not be decoded: Encapsulated Pixel Data holds 2 of 20 frames$/,
    ],
  ])(
    'reports the frames past the end of %s Pixel Data once as playback reaches them',
    async (_encoding, instance, failure) => {
      const image = clipOf(instance());
      const errors = errorsOf(image);

      expect(await load(image)).toEqual([]);
      for (let frame = 0; frame < 20; frame += 1)
        await image.getFrame(frame).catch(() => {});

      expect(errors).toEqual([expect.stringMatching(failure)]);
      image.dispose();
    }
  );

  it('reads the pixels again when a load is retried after a failed read', async () => {
    const image = clipOf(offlineOnce());

    expect((await load(image)).map(({ message }) => message)).toEqual([
      'File cine-sop could not be read: offline',
    ]);
    expect(await load(image)).toEqual([]);
    expect(scalarsOf(image)).toEqual(RETRIED_FIRST_FRAME);
    image.dispose();
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['HTTP 503', async () => new Response(null, { status: 503 })],
  ])('reads the pixels again after %s and loads', async (_, failure) => {
    const { instance, requests } = answeredClip((request) =>
      request === 1 ? failure() : undefined
    );
    const image = clipOf(instance, { retryDelay: () => 0 });

    expect(await load(image)).toEqual([]);
    expect(requests()).toBe(2);
    expect(scalarsOf(image)).toEqual(RETRIED_FIRST_FRAME);
    image.dispose();
  });

  it('fails a read that fails three times, naming the last failure', async () => {
    const { instance, requests } = answeredClip(
      async () => new Response(null, { status: 502 })
    );
    const image = clipOf(instance, { retryDelay: () => 0 });

    expect((await load(image)).map(({ message }) => message)).toEqual([
      'File cine-sop could not be read: HTTP 502 for https://example.test/cine.dcm after 3 attempts',
    ]);
    expect(requests()).toBe(3);
    image.dispose();
  });

  it('reads the pixels once when the server answers HTTP 404', async () => {
    const { instance, requests } = answeredClip(
      async () => new Response(null, { status: 404 })
    );
    const image = clipOf(instance, { retryDelay: () => 0 });

    expect((await load(image)).map(({ message }) => message)).toEqual([
      'File cine-sop could not be read: HTTP 404 for https://example.test/cine.dcm',
    ]);
    expect(requests()).toBe(1);
    image.dispose();
  });

  it('does not read a clip again once a copy replaced it', async () => {
    let answer503: () => void = () => {};
    const { instance, requests } = answeredClip(
      () =>
        new Promise<Response>((resolve) => {
          answer503 = () => resolve(new Response(null, { status: 503 }));
        })
    );
    const image = clipOf(instance, { retryDelay: () => 0 });
    const firstFrame = image.getFrame(0);
    await vi.waitFor(() => expect(requests()).toBe(1));

    image.resupply(cineInstance());
    answer503();

    await expect(firstFrame).rejects.toThrow('Clip resupplied');
    expect(requests()).toBe(1);
    expect(await load(image)).toEqual([]);
    image.dispose();
  });

  it('makes a thumbnail once a read that failed succeeds on retry', async () => {
    const image = clipOf(offlineOnce(), {
      encodeThumbnail: ({ width, height, rgb }) =>
        `${width}x${height}:${rgb.join(',')}`,
    });
    image.addEventListener('error', () => {});

    expect(await image.getThumbnail()).toBeUndefined();
    expect(await load(image)).toEqual([]);
    expect(await image.getThumbnail()).toBe(`2x2:${RETRIED_FIRST_FRAME}`);
    image.dispose();
  });

  it('shows the first frame once playback reads it after a failed load', async () => {
    const image = clipOf(offlineOnce());
    expect((await load(image)).map(({ message }) => message)).toEqual([
      'File cine-sop could not be read: offline',
    ]);

    await image.getFrame(0);

    expect(image.getStatus()).toBe('complete');
    expect(scalarsOf(image)).toEqual(RETRIED_FIRST_FRAME);
    image.dispose();
  });

  it('reads a copy supplied after its first frame fails to decode', async () => {
    const reads: string[] = [];
    // Two frames the codec fails on.
    const undecodable = () => jpegClip([codestream(0), codestream(0)]);
    const image = clipOf(recording(undecodable(), 'first', reads));
    expect(await load(image)).not.toEqual([]);

    image.resupply(recording(undecodable(), 'copy', reads));
    await load(image);

    expect(reads).toEqual(['first', 'copy']);
    image.dispose();
  });

  it('decodes a copy supplied in another encoding as that encoding', async () => {
    // Two frames the codec fails on.
    const image = clipOf(jpegClip([codestream(0), codestream(0)]));
    expect(await load(image)).not.toEqual([]);

    image.resupply(cineInstance());

    expect(await load(image)).toEqual([]);
    expect(scalarsOf(image)).toEqual(CINE_FIRST_FRAME);
    image.dispose();
  });

  it('reads a copy supplied while the first read is in flight once', async () => {
    const reads: string[] = [];
    const fourFrames = () =>
      cineInstance(
        { [Tags.NumberOfFrames]: '4' },
        { pixels: new Uint8Array(16) }
      );
    const first = heldSource(new Uint8Array(16));
    const image = clipOf(
      recording({ ...fourFrames(), source: first.source }, 'first', reads)
    );
    image.startLoad();

    image.resupply(recording(fourFrames(), 'copy', reads));
    const loaded = load(image);
    first.fail(new Error('offline'));

    expect(await loaded).toEqual([]);
    await image.getFrame(3);
    expect(reads).toEqual(['first', 'copy']);
    image.dispose();
  });

  it('stops the superseded read when a copy is supplied', async () => {
    const { instance, reads } = unendingClip();
    const image = clipOf(instance);
    image.startLoad();
    expect(reads).toHaveLength(1);

    image.resupply(cineInstance());

    expect(reads[0].aborted).toBe(true);
    expect(await load(image)).toEqual([]);
    expect(scalarsOf(image)).toEqual(CINE_FIRST_FRAME);
    image.dispose();
  });

  it('stops the superseded decode when a copy is supplied', async () => {
    const lanes = fakeCodecLanes({ held: true });
    const clip = jpegClip([codestream(1)]);
    const image = clipOf(clip, {}, lanes);
    const frame = image.getFrame(0);
    await vi.waitFor(() => expect(lanes.jobs).toHaveLength(1));

    image.resupply(clip);

    expect(lanes.resets).toHaveLength(1);
    lanes.release();
    await expect(frame).rejects.toThrow('Clip resupplied');
    image.dispose();
  });

  it("keeps a copy's in-flight frame when the superseded read stops", async () => {
    const pixels = Uint8Array.from({ length: 16 }, (_, index) => index);
    const clip = cineInstance({ [Tags.NumberOfFrames]: '4' }, { pixels });
    const first = heldSource(pixels);
    const copy = heldSource(pixels);
    const image = clipOf({ ...clip, source: first.source });
    const firstFrame = image.getFrame(0);
    image.resupply({ ...clip, source: copy.source });
    const copyFrame = image.getFrame(0);

    await expect(firstFrame).rejects.toThrow('Clip resupplied');
    const again = image.getFrame(0);
    copy.fill();

    expect(await again).toBe(await copyFrame);
    image.dispose();
  });

  it('aborts its pixel read when disposed', () => {
    const { instance, reads } = unendingClip();
    const image = clipOf(instance);

    image.startLoad();
    image.dispose();

    expect(reads).toHaveLength(1);
    expect(reads[0].aborted).toBe(true);
  });
});

describe('DicomCineImage decoding', () => {
  const jpeg = (...body: number[]) =>
    Uint8Array.from([0xff, 0xd8, ...body, 0xff, 0xd9]);
  const first = jpeg(1, 2, 3);
  const second = jpeg(4, 5, 6, 7, 8);

  it.each([true, false])(
    'decodes each JPEG frame of a Part 10 clip on a codec worker, with a populated offset table: %s',
    async (offsetTable) => {
      const lanes = fakeCodecLanes();
      const image = clipOf(
        await readClip({
          rows: 2,
          cols: 2,
          encapsulated: {
            frames: [[first], [second.subarray(0, 4), second.subarray(4)]],
            offsetTable,
          },
        }),
        {},
        lanes
      );

      expect(await rgbOf(image, 1)).toEqual(filled(4));
      expect(await rgbOf(image, 0)).toEqual(filled(1));
      expect(lanes.jobs.map((job) => job.codec)).toEqual(['jpeg', 'jpeg']);
      image.dispose();
    }
  );

  it('decodes each frame when the fragment sequence has a length instead of a delimiter and an element follows it', async () => {
    const bytes = syntheticClipBytes({
      rows: 2,
      cols: 2,
      encapsulated: { frames: [[first], [second]] },
    });
    const delimited = await instanceOf(bytes);
    const { valueOffset } = delimited.pixelData!;
    const sequenceDelimiterLength = 8;
    const defined = bytes.slice(0, bytes.length - sequenceDelimiterLength);
    new DataView(defined.buffer).setUint32(
      valueOffset - 4,
      defined.length - valueOffset,
      true
    );
    const trailingPadding = Uint8Array.from([
      0xfc, 0xff, 0xfc, 0xff, 0x4f, 0x42, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const image = clipOf(
      await instanceOf(concatBytes([defined, trailingPadding]))
    );

    expect(await rgbOf(image, 0)).toEqual(filled(1));
    expect(await rgbOf(image, 1)).toEqual(filled(4));
    image.dispose();
  });

  it('plays the frames that decode and decodes a failed frame once', async () => {
    const lanes = fakeCodecLanes();
    const image = clipOf(
      jpegClip([codestream(1), codestream(0), codestream(3)]),
      {},
      lanes
    );
    const errors = errorsOf(image);

    expect(await load(image)).toEqual([]);
    const failure =
      'File cine-sop, frame 2 could not be decoded: Not a codestream';
    await expect(image.getFrame(1)).rejects.toThrow(failure);
    await expect(image.getFrame(1)).rejects.toThrow(failure);
    expect(await rgbOf(image, 2)).toEqual(filled(3));

    expect([...lanes.firstFrames].sort()).toEqual([0, 1, 2]);
    expect(errors).toEqual([failure]);
    image.dispose();
  });

  it('reports frames that fail to decode for one reason once, and a different reason again', async () => {
    const image = clipOf(
      jpegClip(
        Array.from({ length: 4 }, () => codestream(0)),
        { [Tags.NumberOfFrames]: '6' }
      )
    );
    const errors = errorsOf(image);

    expect(await load(image)).toHaveLength(1);
    for (let pass = 0; pass < 2; pass += 1)
      for (let frame = 0; frame < 6; frame += 1)
        await image.getFrame(frame).catch(() => {});

    expect(errors).toEqual([
      'File cine-sop, frame 1 could not be decoded: Not a codestream',
      'File cine-sop, frame 5 could not be decoded: Encapsulated Pixel Data holds 4 of 6 frames',
    ]);
    image.dispose();
  });

  it('names the file a frame that failed to decode was read from', async () => {
    const clip = jpegClip([codestream(1), codestream(0)]);
    const image = clipOf({
      ...clip,
      source: { ...clip.source, name: 'echo.dcm' },
    });

    await expect(image.getFrame(1)).rejects.toThrow(
      'File echo.dcm, frame 2 could not be decoded: Not a codestream'
    );
    image.dispose();
  });

  it('decodes a failed frame again, and reports it again, on a new load attempt', async () => {
    const lanes = fakeCodecLanes();
    const image = clipOf(jpegClip([codestream(0), codestream(2)]), {}, lanes);

    expect(await load(image)).toHaveLength(1);
    expect(await load(image)).toHaveLength(1);
    expect(lanes.firstFrames.filter((frame) => frame === 0)).toEqual([0, 0]);
    image.dispose();
  });

  it('decodes a frame again once the worker that failed decoding it is replaced', async () => {
    const lanes = fakeCodecLanes();
    let crashed = false;
    const createLane = (): CodecLane => {
      const lane = lanes.createLane();
      return {
        ...lane,
        run: async (job) => {
          if ('firstFrame' in job && job.firstFrame === 1 && !crashed) {
            crashed = true;
            throw new WorkerFailure('DICOM codec worker failed');
          }
          return lane.run(job);
        },
      };
    };
    const image = clipOf(
      jpegClip([codestream(1), codestream(2), codestream(3)]),
      {},
      { createLane }
    );

    expect(await load(image)).toEqual([]);
    await expect(image.getFrame(1)).rejects.toThrow(
      'File cine-sop, frame 2 could not be decoded: DICOM codec worker failed'
    );
    expect(await rgbOf(image, 1)).toEqual(filled(2));
    image.dispose();
  });

  it('decodes a clip read as one value again on a new load attempt', async () => {
    const lanes = fakeCodecLanes();
    let runs = 0;
    // As a worker would, each lane takes the buffers a job hands it.
    const createLane = (): CodecLane => {
      const lane = lanes.createLane();
      return {
        ...lane,
        run: async (job) => {
          const buffers = new Set(
            ('value' in job ? [job.value] : job.frames).map(
              ({ buffer }) => buffer as ArrayBuffer
            )
          );
          const taken = structuredClone(job, { transfer: [...buffers] });
          runs += 1;
          if (runs === 1) throw new Error('DICOM codec worker failed');
          return lane.run(taken);
        },
      };
    };
    const runtime = runtimeOn({ createLane });
    // A High Bit above Bits Stored - 1 decodes every frame from one value.
    const words = Uint16Array.from(
      [1, 2, 3, 4, 5, 6, 7, 8],
      (word) => word << 4
    );
    const image = new DicomCineImage(
      cineInstance(
        {
          [Tags.BitsAllocated]: '16',
          [Tags.BitsStored]: '12',
          [Tags.HighBit]: '15',
        },
        { pixels: new Uint8Array(words.buffer) }
      ),
      { runtime }
    );

    expect((await load(image)).map(({ message }) => message)).toEqual([
      expect.stringContaining('DICOM codec worker failed'),
    ]);
    expect(await load(image)).toEqual([]);
    await expect(image.getFrame(1)).resolves.toBeDefined();
    expect(runs).toBe(2);
    image.dispose();
  });

  it('decodes a multi-frame codec clip without copying its whole read', async () => {
    const FRAME_BYTES = 50_000;
    const image = clipOf(
      jpegClip(
        Array.from({ length: 40 }, (_, frame) =>
          codestream(frame + 1, FRAME_BYTES)
        )
      )
    );
    const { slice } = Uint8Array.prototype;
    const copies: number[] = [];
    const spy = vi
      .spyOn(Uint8Array.prototype, 'slice')
      .mockImplementation(function copy(this: Uint8Array, ...args) {
        const copied = slice.apply(this, args as [number?, number?]);
        copies.push(copied.byteLength);
        return copied;
      });
    try {
      for (let frame = 0; frame < 6; frame += 1) await image.getFrame(frame);
    } finally {
      spy.mockRestore();
    }

    expect(copies.filter((length) => length > FRAME_BYTES + 16)).toEqual([]);
    image.dispose();
  });

  it('never stops a decode while frames are scrubbed', async () => {
    const lanes = fakeCodecLanes({ held: true });
    const image = clipOf(
      jpegClip([1, 2, 3, 4, 5, 6].map((value) => codestream(value))),
      {},
      lanes
    );

    const scrubbed = [0, 3, 1, 5, 2, 4, 3, 0].map((frame) =>
      image.getFrame(frame)
    );
    lanes.release();
    const frames = await Promise.all(scrubbed);

    expect(frames.map(({ rgb }) => rgb[0])).toEqual([1, 4, 2, 6, 3, 5, 4, 1]);
    expect(lanes.resets).toEqual([]);
    expect(lanes.jobs).toHaveLength(6);
    image.dispose();
  });

  it('stops its decodes when disposed', async () => {
    const lanes = fakeCodecLanes({ held: true });
    const image = clipOf(jpegClip([codestream(1), codestream(2)]), {}, lanes);
    const errors = errorsOf(image);

    const frame = image.getFrame(0);
    await expect.poll(() => lanes.jobs.length).toBeGreaterThan(0);
    image.dispose();

    await expect(frame).rejects.toThrow('Image disposed');
    expect(lanes.resets).not.toEqual([]);
    expect(errors).toEqual([]);
  });

  it('stops its decodes, reporting nothing, when the runtime is disposed', async () => {
    const lanes = fakeCodecLanes({ held: true });
    const runtime = runtimeOn(lanes);
    const image = new DicomCineImage(jpegClip([codestream(1), codestream(2)]), {
      runtime,
    });
    const errors = errorsOf(image);

    const frame = image.getFrame(0);
    runtime.dispose();

    await expect(frame).rejects.toThrow('DICOM runtime disposed');
    expect(errors).toEqual([]);
    image.dispose();
  });

  it('keeps every frame of a unit that decodes several at once', async () => {
    let decodes = 0;
    const wholeClip: PixelDecoder = {
      name: 'Whole clip',
      plan: () => [
        {
          firstFrame: 0,
          frames: 2,
          decode: (bytes) => {
            decodes += 1;
            return {
              data: Uint8Array.from(bytes),
              size: [2, 2, 2],
              components: 1,
            };
          },
        },
      ],
    };
    const runtime = createDicomRuntime({
      decoders: () => ({
        byTransferSyntax: new Map([[TS_EXPLICIT_VR_LE, wholeClip]]),
        names: new Map(),
      }),
    });
    runtimes.push(runtime);
    const image = new DicomCineImage(cineInstance(), { runtime });

    expect(await rgbOf(image, 1)).toEqual(grayRgb([50, 60, 70, 80]));
    expect(await rgbOf(image, 0)).toEqual(CINE_FIRST_FRAME);
    expect(decodes).toBe(1);
    image.dispose();
  });

  it('loads a clip whose header declares no Columns one pixel wide, failing to load', async () => {
    const image = clipOf(
      jpegClip([codestream(1), codestream(2)], { [Tags.Columns]: '' })
    );

    expect(image.getVtkImageData().getDimensions()).toEqual([1, 2, 1]);
    expect((await load(image)).map(({ message }) => message)).toEqual([
      'File cine-sop cannot be decoded: The header declares no Rows or Columns',
    ]);
    image.dispose();
  });

  it('refuses a clip declaring more frames than it loads before planning them', async () => {
    const lanes = fakeCodecLanes();
    const image = clipOf(
      jpegClip([codestream(1)], { [Tags.NumberOfFrames]: '10000000' }),
      {},
      lanes
    );

    expect((await load(image)).map(({ message }) => message)).toEqual([
      'File cine-sop cannot be decoded: Number of Frames is 10000000; a clip of more than 100000 frames is not loaded',
    ]);
    expect(lanes.jobs).toEqual([]);
    image.dispose();
  });

  it('loads a clip declaring as many frames as it loads', async () => {
    const image = clipOf(
      cineInstance({ [Tags.NumberOfFrames]: String(MOST_CLIP_FRAMES) })
    );

    expect(await load(image)).toEqual([]);
    expect(image.getNumberOfFrames()).toBe(MOST_CLIP_FRAMES);
    image.dispose();
  });

  it('reports a clip no decoder reads as its load error', async () => {
    const image = clipOf(
      cineInstance({}, { transferSyntaxUid: '1.2.840.10008.1.2.4.100' })
    );

    expect((await load(image)).map(({ message }) => message)).toEqual([
      expect.stringMatching(
        /^File cine-sop cannot be decoded: Known transfer syntax MPEG2 Main Profile .* has no decoder/
      ),
    ]);
    image.dispose();
  });
});
