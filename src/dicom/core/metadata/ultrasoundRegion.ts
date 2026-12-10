import { datasetNumber } from './datasetAccess';
import { sequenceItems, type DicomDataset } from './dicomDataset';
import { Tags } from './dicomTags';

// DICOM unit codes for PhysicalUnitsXDirection / YDirection.
// See DICOM PS3.3 C.8.5.5.1.15. The only spatial spacing code defined for
// this field is 3 (cm). Other codes (0=none, 1=percent, 2=dB, 4=seconds,
// 5=hertz, 6=dB/sec, 7=cm/sec, 8=cm², 9=cm²/sec, 10=cm³, 11=cm³/sec,
// 12=degrees) are time, frequency, velocity, area, volume, or angle, so
// they are not converted to a VTK image spacing.
const US_UNIT_CENTIMETERS = 3;

// Returns the multiplier that converts a physical-delta value in the given
// unit to millimeters, or undefined when the unit is not a spatial spacing.
export const unitToMm = (code: number): number | undefined => {
  if (code === US_UNIT_CENTIMETERS) return 10;
  return undefined;
};

/** One item's spacing values, each NaN when absent or not a number. */
type UltrasoundRegion = {
  physicalDeltaX: number;
  physicalDeltaY: number;
  physicalUnitsXDirection: number;
  physicalUnitsYDirection: number;
};

const readRegion = (item: DicomDataset): UltrasoundRegion => {
  const value = (tag: string) => datasetNumber(item, tag);
  return {
    physicalDeltaX: value(Tags.PhysicalDeltaX),
    physicalDeltaY: value(Tags.PhysicalDeltaY),
    physicalUnitsXDirection: value(Tags.PhysicalUnitsXDirection),
    physicalUnitsYDirection: value(Tags.PhysicalUnitsYDirection),
  };
};

/**
 * Column and row spacing in mm, or undefined unless both axes are distances.
 * A delta's sign does not mirror the image.
 */
function distanceSpacingMm(region: UltrasoundRegion) {
  const xFactor = unitToMm(region.physicalUnitsXDirection);
  const yFactor = unitToMm(region.physicalUnitsYDirection);
  if (xFactor === undefined || yFactor === undefined) return undefined;
  return [
    Math.abs(region.physicalDeltaX * xFactor),
    Math.abs(region.physicalDeltaY * yFactor),
  ];
}

/**
 * Display spacing from the first region whose axes are both distances. It is
 * declared only when that region is the image's single region, since several
 * regions may calibrate differently. Warnings are [title, details].
 */
export function ultrasoundCalibration(dataset: DicomDataset) {
  const regions = sequenceItems(dataset, Tags.SequenceOfUltrasoundRegions).map(
    readRegion
  );
  const region = regions.find((item) => distanceSpacingMm(item) !== undefined);
  const spacing = region && distanceSpacingMm(region);
  if (!region || !spacing) return undefined;
  if (!spacing.every((value) => Number.isFinite(value) && value !== 0))
    return {
      warning: [
        'Invalid ultrasound calibration',
        `The ultrasound region declares PhysicalDeltaX=${region.physicalDeltaX} and PhysicalDeltaY=${region.physicalDeltaY}. Measurements use the image pixel spacing instead.`,
      ] as [string, string],
    };
  return { spacing, declared: regions.length === 1 };
}
