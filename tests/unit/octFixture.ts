import { allocateVolume } from '@/src/dicom/core/volume/allocateVolume';
import { createDicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import { fromBlob } from '@/src/dicom/core/source/byteSource';
import { getDatasetTag } from '@/src/dicom/core/metadata/datasetAccess';
import {
  readInstance,
  type Instance,
} from '@/src/dicom/core/instance/readInstance';
import {
  decodingWith,
  plannedUpdate,
  type WholeInstanceDecode,
} from '@/tests/dicomVolumeFixtures';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import { useImageCacheStore } from '@/src/store/image-cache';
import { useViewStore } from '@/src/store/views';
import { untilLoaded } from '@/src/composables/untilLoaded';
import type { Maybe } from '@/src/types';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';

import { createSyntheticOCT } from '../fixtures/oct/dicom';

/** Reads a file's header the way the importer does, on the main thread. */
export const readFixtureInstance = (file: Blob) =>
  readInstance(fromBlob(file), new AbortController().signal);

/**
 * Allocates these instances as one volume. A group the planner would split
 * sits on no lattice, so it is allocated in the given order as an irregular
 * stack.
 */
export function volumeOf(instances: Instance[]) {
  const update = plannedUpdate(instances);
  if (update.members.length === instances.length) return allocateVolume(update);
  return allocateVolume({
    members: instances,
    collection: {
      ...plannedUpdate([instances[0]]).collection,
      reconstruction: {
        kind: 'irregular',
        reason: 'unreadable-geometry',
      },
    },
  });
}

// Decodes every frame of an uncompressed little endian 16 bit instance.
const decodeOCT: WholeInstanceDecode = ({ instance, bytes }) => {
  const { valueOffset, length } = instance.pixelData!;
  const values = new DataView(bytes.buffer, bytes.byteOffset + valueOffset);
  const count = (tag: string, fallback?: number) =>
    Number(getDatasetTag(instance.dataset, tag) ?? fallback);
  return {
    size: [count('00280011'), count('00280010'), count('00280008', 1)],
    data: Uint16Array.from({ length: length! / 2 }, (_, index) =>
      values.getUint16(index * 2, true)
    ),
    components: count('00280002', 1),
  };
};

/** A DICOM image that decodes synthetic OCT pixels without a WASM worker. */
export function octImage({ deferDecode }: { deferDecode?: boolean } = {}) {
  let releaseDecode = () => {};
  const decodeGate = new Promise<void>((resolve) => {
    releaseDecode = resolve;
  });
  if (!deferDecode) releaseDecode();
  const image = new DicomVolumeImage({
    runtime: createDicomRuntime(
      decodingWith(async (request, signal) => {
        await decodeGate;
        return decodeOCT(request, signal);
      })
    ),
  });
  return { image, releaseDecode };
}

/** Uses synthetic pixels and the production header reader without a WASM worker. */
export async function createOCTFixture({
  deferDecode,
  ...synthetic
}: Parameters<typeof createSyntheticOCT>[0] & { deferDecode?: boolean } = {}) {
  const bytes = Uint8Array.from(createSyntheticOCT(synthetic));
  return {
    ...octImage({ deferDecode }),
    instance: await readFixtureInstance(new File([bytes], 'synthetic-oct.dcm')),
  };
}

/** Replaces the first layout view with an active En face view of `dataID`. */
export function activateEnFace(dataID: Maybe<string>) {
  const views = useViewStore();
  views.replaceView(views.layoutViews[0].id, {
    name: 'En face',
    type: 'EnFace',
    dataID,
    options: {},
  });
  const viewID = views.layoutViews[0].id;
  views.setActiveView(viewID);
  return viewID;
}

/** Caches and loads a synthetic OCT; `releases` collects its decode gate for cleanup. */
export async function loadOCT(
  releases: (() => void)[],
  id = 'retina-oct',
  {
    prepare,
    ...options
  }: Parameters<typeof createOCTFixture>[0] & {
    /** Edits the parsed header before the volume is allocated. */
    prepare?: (dataset: DicomDataset) => void;
  } = {}
) {
  const fixture = await createOCTFixture(options);
  releases.push(fixture.releaseDecode);
  prepare?.(fixture.instance.dataset);
  fixture.image.setVolume(volumeOf([fixture.instance]));
  useImageCacheStore().addProgressiveImage(fixture.image, { id });
  if (!options.deferDecode) await untilLoaded(id);
  return id;
}
