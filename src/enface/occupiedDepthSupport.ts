import { cachedBy } from '@/src/dicom/core/utils';
import { useImageCacheStore } from '@/src/store/image-cache';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import type { Maybe } from '@/src/types';
import type { Volume } from '@/src/dicom/core/volume/allocateVolume';
import { geometryReason } from './seriesGeometry';

function dicomSupport(volume: Volume) {
  const reason = geometryReason(volume);
  return {
    reason: reason ? `${reason} Occupied depth is unavailable.` : null,
    calibratedAxes: volume.spacingDeclared,
  };
}

// A volume's geometry never changes, so each is judged at most once.
const cachedSupport = cachedBy(dicomSupport);

const loadedVolume = (image: unknown) =>
  image instanceof DicomVolumeImage && image.isLoaded()
    ? image.getVolume()
    : undefined;

/** DICOM series evidence for physical occupied depth; other images use their loaded grid. */
export function getOccupiedDepthSupport(imageID: Maybe<string>) {
  const cache = useImageCacheStore();
  const volume = loadedVolume(cache.imageById[imageID || '']);
  if (!volume || !cache.getVtkImageData(imageID))
    return { reason: null, calibratedAxes: undefined };
  return cachedSupport(volume);
}
