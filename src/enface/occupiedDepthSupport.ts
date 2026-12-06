import type vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { useImageCacheStore } from '@/src/store/image-cache';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import type { Maybe } from '@/src/types';
import { getDatasetModality } from '@/src/dicom/core/metadata/datasetAccess';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import {
  readUltrasoundRegions,
  unitToMm,
} from '@/src/dicom/core/metadata/ultrasoundRegion';
import type { Volume } from '@/src/dicom/core/volume/allocateVolume';
import {
  declaredPixelSpacing,
  dicomVolumeGeometry,
} from '@/src/core/streaming/dicom/seriesGeometry';

function inPlaneSpacing(dataset: DicomDataset) {
  const declared = declaredPixelSpacing(dataset);
  if (getDatasetModality(dataset) !== 'US') return declared;
  const regions = readUltrasoundRegions(dataset);
  if (!regions.region || regions.regionCount > 1) return declared;
  const { region } = regions;
  const xFactor = unitToMm(region.physicalUnitsXDirection);
  const yFactor = unitToMm(region.physicalUnitsYDirection);
  if (xFactor === undefined || yFactor === undefined) return declared;
  const spacing = [
    region.physicalDeltaX * xFactor,
    region.physicalDeltaY * yFactor,
  ];
  return spacing.every((value) => Number.isFinite(value) && value !== 0)
    ? spacing.map(Math.abs)
    : declared;
}

function dicomSupport(volume: Volume, data: vtkImageData) {
  const series = dicomVolumeGeometry(volume, data.getSpacing(), inPlaneSpacing);
  return {
    reason: series.reason
      ? `${series.reason} Occupied depth is unavailable.`
      : null,
    calibratedAxes: series.calibratedAxes,
  };
}

const supportCache = new WeakMap<
  vtkImageData,
  { key: string; support: ReturnType<typeof dicomSupport> }
>();

const loadedVolume = (image: unknown) =>
  image instanceof DicomVolumeImage && image.isLoaded() && !image.isLoading()
    ? image.getVolume()
    : undefined;

/** DICOM series evidence for physical occupied depth; other images use their loaded grid. */
export function getOccupiedDepthSupport(imageID: Maybe<string>) {
  const cache = useImageCacheStore();
  const volume = loadedVolume(cache.imageById[imageID || '']);
  const data = cache.getVtkImageData(imageID);
  if (!volume || !data) return { reason: null, calibratedAxes: undefined };
  const key = data.getSpacing().join(',');
  const cached = supportCache.get(data);
  if (cached?.key === key) return cached.support;
  const support = dicomSupport(volume, data);
  supportCache.set(data, { key, support });
  return support;
}
