import { getDatasetModality } from '../metadata/datasetAccess';
import { ultrasoundCalibration } from '../metadata/ultrasoundRegion';
import type { VolumeSource } from './volumeLayout';

type Spacing = { spacing: number[]; spacingDeclared: boolean[] };

/** Applies the ultrasound region calibration of the first instance; warnings are [title, details]. */
export function applyUltrasoundSpacing(
  layout: Spacing,
  sources: readonly VolumeSource[]
): Spacing & { warnings: Array<[string, string]> } {
  const { spacing, spacingDeclared } = layout;
  const unchanged = { spacing, spacingDeclared, warnings: [] };
  if (getDatasetModality(sources[0].dataset) !== 'US') return unchanged;
  const calibration = ultrasoundCalibration(sources[0].dataset);
  if (calibration?.warning)
    return { ...unchanged, warnings: [calibration.warning] };
  if (!calibration?.spacing) return unchanged;
  const { declared } = calibration;
  return {
    spacing: [...calibration.spacing, spacing[2]],
    spacingDeclared: [declared, declared, spacingDeclared[2]],
    warnings: [],
  };
}
