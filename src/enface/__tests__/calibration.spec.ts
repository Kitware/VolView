import { describe, expect, it } from 'vitest';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';
import { toVtkImageData } from '@/src/dicom/vtk/volumeImage';
import { volumeOf } from '@/tests/unit/octFixture';
import { OPHTHALMIC_TOMOGRAPHY_SOP } from '@/src/dicom/core/metadata/ophthalmic';
import { fullMaskDepthMicrons } from './depthFixture';

describe('OCT occupied depth through DICOM allocation', () => {
  it.each(['0.0104\\0', '0.0104\\NaN'])(
    'measures the declared A-line spacing when another axis is unavailable: %s',
    (pixelSpacing) => {
      const metadata = datasetFromTags(
        Object.entries({
          [Tags.SOPClassUID]: OPHTHALMIC_TOMOGRAPHY_SOP,
          [Tags.Rows]: '2',
          [Tags.Columns]: '2',
          [Tags.NumberOfFrames]: '2',
          [Tags.BitsStored]: '16',
          [Tags.PixelRepresentation]: '0',
          [Tags.PixelSpacing]: pixelSpacing,
          [Tags.SpacingBetweenSlices]: '0.1',
        })
      );
      const image = toVtkImageData(volumeOf([instanceFor(metadata)]));
      expect(image.getSpacing()).toEqual([1, 0.0104, 0.1]);
      expect(fullMaskDepthMicrons(image)).toEqual(Array(4).fill(20.8));
      image.delete();
    }
  );
});
