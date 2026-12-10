import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { readInstance } from '@/src/dicom/core/instance/readInstance';
import { fromBlob } from '@/src/dicom/core/source/byteSource';
import { createDicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { nativePixelDicom } from '@/tests/nativePixelDicom';
import {
  imageFactory,
  membersOf,
  sliceFor,
} from '@/src/store/__tests__/dicomImportFixtures';

const JPEG_2000 = '1.2.840.10008.1.2.4.90';

/** A JPEG 2000 slice whose header leaves Bits Stored for the codec to give. */
const encapsulatedWithoutBits = (sop: string, z: number) =>
  Object.freeze({
    ...sliceFor({ sop, z, tags: { [Tags.BitsStored]: '' } }),
    transferSyntaxUid: JPEG_2000,
  });

/** Images that decode with the real decoders, as the app's do. */
const decodingImages = () => {
  const runtime = createDicomRuntime({});
  const created: DicomVolumeImage[] = [];
  onTestFinished(() => {
    created.forEach((image) => image.dispose());
    runtime.dispose();
  });
  const createImage = () => {
    const image = new DicomVolumeImage({ runtime, encodeThumbnail: () => '' });
    created.push(image);
    return image;
  };
  return { created, createImage };
};

const firstError = (image: DicomVolumeImage) =>
  new Promise<Error>((resolve) => {
    image.addEventListener('error', resolve);
  });

describe('DICOM store collection failures', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('allocates a series whose encapsulated slices declare no usable Bits Stored', () => {
    const { created, createImage } = imageFactory();

    const result = useDICOMStore().importInstances(
      [encapsulatedWithoutBits('a', 0), encapsulatedWithoutBits('b', 1)],
      { createImage }
    );

    expect(result.failures).toEqual([]);
    expect(created.map(membersOf)).toEqual([['a', 'b']]);
  });

  it('loads a lone single frame whose Pixel Data runs short as a volume that reports a load error', async () => {
    const bytes = nativePixelDicom({ rows: 4, columns: 3, heldRows: 2 });
    const instance = await readInstance(
      fromBlob(new Blob([bytes as BlobPart])),
      new AbortController().signal
    );
    const { created, createImage } = decodingImages();

    const result = useDICOMStore().importInstances([instance], {
      createImage,
    });
    const [image] = created;
    const error = firstError(image);

    expect(result.failures).toEqual([]);
    expect(image.getVtkImageData().getDimensions()).toEqual([3, 4, 1]);
    expect((await error).message).toMatch(
      /could not be decoded: A frame needs 24 bytes of Pixel Data; 12 were read/
    );
  });
});
