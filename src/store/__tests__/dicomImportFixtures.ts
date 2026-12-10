import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';
import { createDicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import { fromBlob, type ByteSource } from '@/src/dicom/core/source/byteSource';
import { getDatasetTag } from '@/src/dicom/core/metadata/datasetAccess';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { onTestFinished, expect } from 'vitest';
import {
  decodingWith,
  type WholeInstanceDecode,
} from '@/tests/dicomVolumeFixtures';
import { tilt } from '@/tests/dicomOrientationFixtures';
import DicomVolumeImage, {
  type DicomVolumeImageInit,
} from '@/src/core/streaming/dicomVolumeImage';
import { cineInstance } from '@/src/core/cine/__tests__/cineFixtures';
import {
  sourceIdentity,
  uriToDataSource,
  type DataSource,
  type DicomInstanceSource,
  type FileSource,
} from '@/src/io/import/dataSource';
import { FILE_EXT_TO_MIME } from '@/src/io/mimeTypes';
import { importDicomInstanceSources } from '@/src/io/import/importDataSources';
import { useDatasetStore } from '@/src/store/datasets';
import {
  useDICOMStore,
  type ImportInstancesResult,
} from '@/src/store/datasets-dicom';

export const SERIES_UID = '1.2.826.0.1.3680043.9.7';
export const OTHER_SERIES_UID = '1.2.826.0.1.3680043.9.8';
export const STUDY_UID = '1.2.826.0.1.3680043.9.1';
export const PATIENT_ID = 'patient-1';

type SliceOptions = {
  sop: string;
  series?: string;
  z?: number;
  rows?: string;
  orientation?: string;
  // Extra tags, keyed 'gggg|eeee'; a fixed tag given here is replaced.
  tags?: Record<string, string>;
  source?: ByteSource;
};

/** One planned slice header, as `readInstance` hands it back. */
export function sliceFor({
  sop,
  series = SERIES_UID,
  z = 0,
  rows = '4',
  orientation = '1\\0\\0\\0\\1\\0',
  tags = {},
  source = fromBlob(new Blob([sop])),
}: SliceOptions) {
  const metadata = [
    [Tags.SOPClassUID, '1.2.840.10008.5.1.4.1.1.4'],
    [Tags.NumberOfFrames, '1'],
    [Tags.SOPInstanceUID, sop],
    [Tags.PatientID, PATIENT_ID],
    [Tags.PatientName, 'Test Patient'],
    [Tags.PatientBirthDate, ''],
    [Tags.PatientSex, ''],
    [Tags.StudyID, 'study-1'],
    [Tags.StudyInstanceUID, STUDY_UID],
    [Tags.StudyDate, ''],
    [Tags.StudyTime, ''],
    [Tags.AccessionNumber, ''],
    [Tags.StudyDescription, ''],
    [Tags.Modality, 'MR'],
    [Tags.SeriesInstanceUID, series],
    [Tags.SeriesNumber, '7'],
    [Tags.SeriesDescription, 'Imported series'],
    [Tags.WindowLevel, ''],
    [Tags.WindowWidth, ''],
    [Tags.Rows, rows],
    [Tags.Columns, '4'],
    [Tags.SamplesPerPixel, '1'],
    [Tags.BitsStored, '16'],
    [Tags.PixelRepresentation, '0'],
    [Tags.ImageOrientationPatient, orientation],
    [Tags.ImagePositionPatient, `0\\0\\${z}`],
    [Tags.InstanceNumber, String(z + 1)],
  ] as Array<[string, string]>;
  const merged = new Map([...metadata, ...Object.entries(tags)]);
  return instanceFor(datasetFromTags(merged), source);
}

/** Slices of one acquisition pass, tagged with its Acquisition Number. */
export const acquisition = (
  number: string,
  zs: number[],
  orientation?: string
) =>
  zs.map((z, i) =>
    sliceFor({
      sop: `acq${number}-${i}`,
      z,
      orientation,
      tags: { [Tags.AcquisitionNumber]: number },
    })
  );

/** The slices of each phase of a dynamic series, phase 1 first. */
export const temporalPhases = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    [0, 1].map((z) =>
      sliceFor({
        sop: `phase${index + 1}-${z}`,
        z,
        tags: { [Tags.TemporalPositionIdentifier]: String(index + 1) },
      })
    )
  );

/**
 * Orientation agreement is a tolerance, so a bucket depends on which instance
 * the walk meets first. `one` and `three` agree with each other and plan as a
 * single collection; once `zero` and `two` arrive the walk starts from `zero`,
 * and a fresh plan splits the pair into {zero, one} and {two, three}.
 */
export const splitting = () => ({
  zero: sliceFor({ sop: 'sop-0', z: 0, orientation: tilt(0) }),
  one: sliceFor({ sop: 'sop-1', z: 1, orientation: tilt(0.013) }),
  two: sliceFor({ sop: 'sop-2', z: 2, orientation: tilt(0.039) }),
  three: sliceFor({ sop: 'sop-3', z: 3, orientation: tilt(0.026) }),
});

/** A header whose volume is too large to allocate. */
export const unallocatableFor = (options: SliceOptions) =>
  sliceFor({ ...options, rows: String(2 ** 52) });

export const ALLOCATION_FAILURE = /could not be allocated/;

export const sopOf = (instance: Instance) =>
  getDatasetTag(instance.dataset, Tags.SOPInstanceUID);

/** The one volume an import landed. */
export const onlyId = ({ volumes }: Pick<ImportInstancesResult, 'volumes'>) => {
  const ids = Object.keys(volumes);
  expect(ids).toHaveLength(1);
  return ids[0];
};

/** The message of the one series an import could not commit. */
export const onlyFailure = ({
  failures,
}: Pick<ImportInstancesResult, 'failures'>) => {
  expect(failures).toHaveLength(1);
  return failures[0].error.message;
};

/** An instance as the import pipeline hands it on, read from a URL. */
export const sourceFor = (instance: Instance) => {
  const name = `${sopOf(instance)}.dcm`;
  return {
    type: 'dicom',
    instance,
    parent: uriToDataSource(
      `https://example.test/${name}`,
      name,
      FILE_EXT_TO_MIME.dcm
    ),
  } satisfies DataSource & DicomInstanceSource;
};

/**
 * A slice without a SOP Instance UID read from `file`, keyed by the file as
 * the import handler keys it. `source` stands in for the file's bytes.
 */
export const sopLessFileSlice = (
  file: File,
  z: number,
  source?: ByteSource
) => {
  const parent: FileSource = {
    type: 'file',
    file,
    fileType: FILE_EXT_TO_MIME.dcm,
  };
  return {
    type: 'dicom',
    instance: {
      ...sliceFor({ sop: '', z, source }),
      key: sourceIdentity(parent),
    },
    parent,
  } satisfies DataSource & DicomInstanceSource;
};

/** The SOP Instance UIDs a dataset's saved provenance names, in order. */
export const sopsOfDataset = (dataSource: DataSource | undefined) => {
  if (dataSource?.type !== 'collection') throw new Error('Expected collection');
  return dataSource.sources.map((src) => {
    if (src.type !== 'dicom') throw new Error('Expected a DICOM source');
    return sopOf(src.instance);
  });
};

const numberTag = (instance: Instance, tag: string) =>
  Number(getDatasetTag(instance.dataset, tag));

/** Fills each slice with its InstanceNumber, without a decoder worker. */
export const instanceNumberDecoder: WholeInstanceDecode = async ({
  instance,
}) => {
  const size = [
    numberTag(instance, Tags.Columns),
    numberTag(instance, Tags.Rows),
    1,
  ] as const;
  return {
    size,
    data: new Uint16Array(size[0] * size[1]).fill(
      numberTag(instance, Tags.InstanceNumber)
    ),
    components: 1,
  };
};

// Module scope, so a live image does not pin the factory's record of images.
const noThumbnail = () => '';

/** Records every DICOM image the store creates, decoding without workers. */
export function imageFactory(
  decoder: WholeInstanceDecode = instanceNumberDecoder,
  imageOptions: DicomVolumeImageInit = {}
) {
  const runtime = createDicomRuntime({
    ...decodingWith(decoder),
    decodeConcurrency: 1,
  });
  // A load that outlives its test calls store actions later, and an action
  // makes its own pinia the active one under whichever test runs then.
  onTestFinished(() => runtime.dispose());
  const created: DicomVolumeImage[] = [];
  const createImage = () => {
    const image = new DicomVolumeImage({
      runtime,
      encodeThumbnail: noThumbnail,
      ...imageOptions,
    });
    created.push(image);
    return image;
  };
  return { created, createImage, runtime };
}

/** Records what an import tells the user, as [title, details]. */
export const recordWarnings = () => {
  const warnings: Array<[string, string]> = [];
  const warn = (title: string, details: string) => {
    warnings.push([title, details]);
  };
  return { warnings, warn };
};

/**
 * Imports DICOM sources through the store, as the app does, and by default
 * adds what they publish to the dataset store.
 */
export const storeImporter =
  (
    {
      createImage,
      warn,
    }: Pick<ReturnType<typeof imageFactory>, 'createImage'> &
      Partial<Pick<ReturnType<typeof recordWarnings>, 'warn'>>,
    { publish = true } = {}
  ) =>
  (sources: DicomInstanceSource[]) => {
    const result = importDicomInstanceSources(sources, (instances, hooks) =>
      useDICOMStore().importInstances(instances, {
        createImage,
        ...(warn && { warn }),
        ...hooks,
      })
    );
    if (publish) useDatasetStore().addDataSources(result.published);
    return result;
  };

/** The first sample of every slice the image shows. */
export const sliceValues = (image: DicomVolumeImage) => {
  const data = image.getVtkImageData();
  const [columns, rows, slices] = data.getDimensions();
  const scalars = data.getPointData().getScalars().getData();
  return Array.from(
    { length: slices },
    (_, slice) => scalars[slice * columns * rows]
  );
};

/** The SOP Instance UIDs an image is built from, in planned order. */
export const membersOf = (image: DicomVolumeImage) =>
  image.getInstances().map(sopOf);

/** A single ultrasound multi-frame instance, which the store routes to cine. */
export const cineFor = (sop: string, { series = SERIES_UID } = {}) =>
  cineInstance({
    [Tags.SOPInstanceUID]: sop,
    [Tags.StudyInstanceUID]: STUDY_UID,
    [Tags.SeriesInstanceUID]: series,
    [Tags.SeriesNumber]: '7',
    [Tags.SeriesDescription]: 'Imported cine',
  });
