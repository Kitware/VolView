import type { DicomDataset } from '../metadata/dicomDataset';
import { readGeometryFacts, sliceNormalOf } from '../collections/instanceFacts';
import type { Reconstruction } from '../collections/reconstructVolume';
import { readNmReconstruction } from '../metadata/nmReconstruction';

export function nmGeometry(metadata: DicomDataset) {
  const nm = readNmReconstruction(metadata);
  // Frames that are no single spatial stack load as a plain frame stack.
  if (nm === undefined || 'error' in nm) return undefined;
  const geometry = readGeometryFacts(metadata);
  const normal = sliceNormalOf(geometry.orientation);
  const step = nm.sliceSpacing || 1;
  const direction = normal?.map((value) => value * Math.sign(step));
  const reconstruction: Reconstruction = {
    kind: 'regular',
    sliceSpacing: nm.sliceSpacing ? Math.abs(nm.sliceSpacing) : undefined,
  };
  return { ...geometry, direction, reconstruction };
}
