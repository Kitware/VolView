import {
  isOCTDataset,
  octAcquisitionReason,
} from '@/src/core/streaming/dicom/octMetadata';
import {
  dicomVolumeGeometry,
  separateInstances,
  skewReason,
} from '@/src/core/streaming/dicom/seriesGeometry';
import type { Volume } from '@/src/dicom/core/volume/allocateVolume';
import type vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { useImageCacheStore } from '@/src/store/image-cache';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import type { Maybe } from '@/src/types';
import type { ProgressiveImage } from '@/src/core/progressiveImage';

function gridReason(data: Maybe<vtkImageData>) {
  if (!data || data.getDimensions().some((n) => n < 2)) {
    return 'En face requires a three-dimensional volume.';
  }
  if (data.getPointData().getScalars()?.getNumberOfComponents() !== 1) {
    return 'En face requires a grayscale volume.';
  }
  return null;
}

function loadReason(
  imageID: Maybe<string>,
  loaded: boolean,
  data: Maybe<vtkImageData>
) {
  const cache = useImageCacheStore();
  if (imageID && cache.imageErrors[imageID]?.length) {
    return 'The volume failed to load completely.';
  }
  if (!loaded) return 'Wait for the complete volume to load.';
  return gridReason(data);
}

// Slice Thickness or 1 mm stands in for an undeclared slow axis, which distorts the projection.
const SLICE_SPACING_REASON =
  'OCT slice spacing is unavailable; spatial reconstruction is required.';

function volumeReason(volume: Volume) {
  const datasets = volume.members.map(({ dataset }) => dataset);
  const acquisition = datasets.map(octAcquisitionReason).find(Boolean);
  if (acquisition) return acquisition;
  if (!datasets.some(isOCTDataset)) return null;
  const skew = skewReason(volume.members);
  if (skew) return skew;
  // Separate B-scan files project even when unevenly placed; only occupied
  // depth needs their lattice. One instance's frames, concatenated or not,
  // must form its raster; a single frame is left to the grid's dimension reason.
  if (separateInstances(volume) || volume.dimensions[2] < 2) return null;
  const { reason, calibratedAxes } = dicomVolumeGeometry(
    volume,
    volume.spacing
  );
  return reason ?? (calibratedAxes[2] ? null : SLICE_SPACING_REASON);
}

// A volume's members never change, so each is judged at most once.
const volumeReasons = new WeakMap<Volume, string | null>();

function acquisitionReason(image: ProgressiveImage) {
  const volume =
    image instanceof DicomVolumeImage ? image.getVolume() : undefined;
  if (!volume) return null;
  let reason = volumeReasons.get(volume);
  if (reason === undefined) {
    reason = volumeReason(volume);
    volumeReasons.set(volume, reason);
  }
  return reason;
}

export function getEnFaceUnavailableReason(imageID: Maybe<string>) {
  const cache = useImageCacheStore();
  const image = cache.imageById[imageID || ''];
  const loaded = Boolean(image?.isLoaded());
  const loading = Boolean(image?.isLoading());
  const data = cache.getVtkImageData(imageID);
  return image
    ? (acquisitionReason(image) ??
        loadReason(imageID, loaded && !loading, data))
    : 'Load a grayscale 3D volume to use En face.';
}
