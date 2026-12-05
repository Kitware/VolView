import { defineStore } from 'pinia';
import {
  allocateVolume,
  memberLoaded,
  type Volume,
} from '@/src/dicom/core/volume/allocateVolume';
import {
  collectionOrder,
  emptyRegistry,
  forgetCollection,
  instanceIdentity,
  registerInstances,
  type InstanceCollectionUpdate,
  type RegistryState,
} from '@/src/dicom/core/collections/instanceRegistry';
import { getDatasetText } from '@/src/dicom/core/metadata/datasetAccess';
import { seriesKeyOf } from '@/src/dicom/core/collections/instanceFacts';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { getFrameText } from '@/src/dicom/core/metadata/functionalGroups';
import { frameCount } from '@/src/dicom/core/pixels/pixelDecoder';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { useImageCacheStore } from '@/src/store/image-cache';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import DicomCineImage from '@/src/core/cine/DicomCineImage';
import { isCineInstance, readCineHeader } from '@/src/core/cine/cineInstance';
import { surfaceWarning } from '@/src/store/messages';
import { viewedSlice } from '@/src/store/dicom-viewed-slice';
import { ensureError, removeFromArray } from '../utils';
import { groupBy } from '@/src/dicom/core/collections/groupBy';

export const ANONYMOUS_PATIENT = 'Anonymous';
export const ANONYMOUS_PATIENT_ID = 'ANONYMOUS';

export type VolumeKeys = {
  patientKey: string;
  studyKey: string;
  volumeKey: string;
};

export type PatientInfo = {
  PatientID: string;
  PatientName: string;
  PatientBirthDate: string;
  PatientSex: string;
};

export type StudyInfo = {
  StudyID: string;
  StudyInstanceUID: string;
  StudyDate: string;
  StudyTime: string;
  AccessionNumber: string;
  StudyDescription: string;
};

export type VolumeInfo = {
  NumberOfSlices: number;
  VolumeID: string;
  Modality: string;
  SeriesInstanceUID: string;
  SeriesNumber: string;
  SeriesDescription: string;
  WindowLevel: string;
  WindowWidth: string;
  // Names the scan a split volume was separated out as ('acquisition 2',
  // 'phase 3, echo 1'). Absent on volumes that were not split.
  splitLabel?: string;
  // For 'cine', NumberOfSlices is the frame count; for 'segmentation', it
  // counts segments times slices. DICOMweb listings leave it out.
  kind?: 'volume' | 'cine' | 'segmentation';
};

type State = {
  // Maps, since patient and study keys are header text that can name an
  // Object member.
  // patientKey -> patient info
  patientInfo: Map<string, PatientInfo>;
  // patientKey -> array of studyKeys
  patientStudies: Map<string, string[]>;

  // studyKey -> study info
  studyInfo: Map<string, StudyInfo>;
  // studyKey -> array of volumeKeys
  studyVolumes: Map<string, string[]>;

  // volumeKey -> volume info
  volumeInfo: Record<string, VolumeInfo>;

  // parent pointers
  // volumeKey -> studyKey
  volumeStudy: Record<string, string>;
  // studyKey -> patientKey
  studyPatient: Map<string, string>;
};

/**
 * Trims and collapses multiple spaces into one.
 * @param name
 * @returns string
 */
const cleanupName = (name: string | undefined) => {
  return (name ?? '').trim().replace(/\s+/g, ' ');
};

export const getDisplayName = (info: VolumeInfo) => {
  const name =
    cleanupName(info.SeriesDescription || info.SeriesNumber) ||
    info.SeriesInstanceUID ||
    'Unnamed series';
  return info.splitLabel ? `${name} (${info.splitLabel})` : name;
};

export const getWindowLevels = (info: VolumeInfo) => {
  const { WindowWidth, WindowLevel } = info;
  if (
    WindowWidth == null ||
    WindowLevel == null ||
    WindowWidth === '' ||
    WindowLevel === ''
  )
    return []; // missing tag
  const widths = WindowWidth.split('\\').map(parseFloat);
  const levels = WindowLevel.split('\\').map(parseFloat);
  if (
    widths.some((w) => Number.isNaN(w)) ||
    levels.some((l) => Number.isNaN(l))
  ) {
    console.error('Invalid WindowWidth or WindowLevel DICOM tags');
    return [];
  }
  if (widths.length !== levels.length) {
    console.error(
      'Different numbers of WindowWidth and WindowLevel DICOM tags'
    );
    return [];
  }
  return widths.map((width, i) => ({ width, level: levels[i] }));
};

type Warn = (title: string, details: string) => void;

export type ImportInstancesDeps = {
  createImage?: (id: string) => DicomVolumeImage;
  /** Tells the user what an import changed or could not load soundly. */
  warn?: Warn;
  /** The members of each volume a restored session saved, kept apart as saved. */
  savedVolumes?: Instance[][];
};

export type ImportInstancesResult = {
  // Collection ID to every member the collection now holds, not just the
  // ones this batch brought, as the copy its image reads.
  volumes: Record<string, Instance[]>;
  // Collection ID to the batch's copies of its members, which a member whose
  // slices loaded does not read.
  supplied: Record<string, readonly Instance[]>;
  // What did not commit: the batch's instances of each series that failed.
  failures: { error: Error; instances: Instance[] }[];
};

type DatabaseRecord = {
  patient: PatientInfo;
  study: StudyInfo;
  volume: VolumeInfo;
  // What the planner wants the user told about this collection.
  warnings: string[];
};

/**
 * One collection's next value, computed before any store is touched. `keep`
 * is a collection already shown as it is planned, with `clip` naming a copy
 * that a cine clip which has not loaded reads instead; `fill` gives a DICOM
 * image its new volume or SEG object.
 */
type Candidate = { id: string; record: DatabaseRecord } & (
  | { kind: 'keep'; clip?: Instance }
  | { kind: 'cine'; image: DicomCineImage }
  | {
      kind: 'dicom';
      shown: DicomVolumeImage | undefined;
      fill: (image: DicomVolumeImage) => void;
    }
);

// Trimmed, so a clip and a volume of one study share their patient key.
const describeSeries = (dataset: DicomDataset) => ({
  patient: {
    PatientID: getDatasetText(dataset, Tags.PatientID),
    PatientName: getDatasetText(dataset, Tags.PatientName),
    PatientBirthDate: getDatasetText(dataset, Tags.PatientBirthDate),
    PatientSex: getDatasetText(dataset, Tags.PatientSex),
  },
  study: {
    StudyID: getDatasetText(dataset, Tags.StudyID),
    StudyInstanceUID: getDatasetText(dataset, Tags.StudyInstanceUID),
    StudyDate: getDatasetText(dataset, Tags.StudyDate),
    StudyTime: getDatasetText(dataset, Tags.StudyTime),
    AccessionNumber: getDatasetText(dataset, Tags.AccessionNumber),
    StudyDescription: getDatasetText(dataset, Tags.StudyDescription),
  },
  series: {
    Modality: getDatasetText(dataset, Tags.Modality),
    SeriesInstanceUID: getDatasetText(dataset, Tags.SeriesInstanceUID),
    SeriesNumber: getDatasetText(dataset, Tags.SeriesNumber),
    SeriesDescription: getDatasetText(dataset, Tags.SeriesDescription),
  },
});

const describeRecord = (
  id: string,
  dataset: DicomDataset,
  volume: Pick<
    VolumeInfo,
    'NumberOfSlices' | 'WindowLevel' | 'WindowWidth' | 'splitLabel' | 'kind'
  >,
  warnings: string[]
): DatabaseRecord => {
  const { patient, study, series } = describeSeries(dataset);
  return {
    patient,
    study,
    volume: { VolumeID: id, ...series, ...volume },
    warnings,
  };
};

// A SEG object's pixels are labels rather than an image.
const isSegmentation = ({ collection }: InstanceCollectionUpdate) =>
  collection.members[0].segmentation === true;

const volumeRecord = (update: InstanceCollectionUpdate) => {
  const { id, members, collection } = update;
  return describeRecord(
    id,
    members[0].dataset,
    {
      NumberOfSlices: members.reduce(
        (sum, member) => sum + frameCount(member.dataset),
        0
      ),
      WindowLevel: getFrameText(members[0].dataset, Tags.WindowLevel),
      WindowWidth: getFrameText(members[0].dataset, Tags.WindowWidth),
      ...(collection.label === undefined
        ? {}
        : { splitLabel: collection.label }),
      kind: isSegmentation(update) ? 'segmentation' : 'volume',
    },
    collection.warnings
  );
};

const cineRecord = (id: string, clip: Instance, numberOfFrames: number) =>
  describeRecord(
    id,
    clip.dataset,
    {
      NumberOfSlices: numberOfFrames,
      WindowLevel: '',
      WindowWidth: '',
      kind: 'cine',
    },
    []
  );

const cineMember = (update: InstanceCollectionUpdate) =>
  !isSegmentation(update) &&
  update.members.length === 1 &&
  isCineInstance(update.members[0])
    ? update.members[0]
    : undefined;

function cineCandidate(id: string, clip: Instance): Candidate {
  const header = readCineHeader(clip);
  const record = cineRecord(id, clip, header.numberOfFrames);
  return { kind: 'cine', id, record, image: new DicomCineImage(clip, header) };
}

function keptClipCandidate(
  update: InstanceCollectionUpdate,
  image: DicomCineImage
): Candidate {
  const { id, members } = update;
  const clip = cineMember(update);
  return {
    kind: 'keep',
    id,
    record: cineRecord(id, members[0], image.getNumberOfFrames()),
    ...(clip && !image.isLoaded() ? { clip } : {}),
  };
}

function fillFor(update: InstanceCollectionUpdate, previous?: Volume) {
  if (isSegmentation(update))
    return (image: DicomVolumeImage) =>
      image.setSegmentation(update.members[0]);
  const volume = allocateVolume(update, previous);
  return (image: DicomVolumeImage) => image.setVolume(volume);
}

// A copy supplied again matters only where its content has not loaded, so a
// loaded image is left as it is.
const resuppliesUnloaded = (
  image: DicomVolumeImage,
  members: readonly Instance[]
) => {
  const volume = image.getVolume();
  if (!volume)
    return !image.isLoaded() && members[0] !== image.getInstances()[0];
  return members.some(
    (member, index) =>
      member !== volume.members[index] && !memberLoaded(volume, index)
  );
};

/** The next value of one planned collection. Pure apart from reading the cache. */
function planCandidate(update: InstanceCollectionUpdate): Candidate {
  const { id } = update;
  const cached = useImageCacheStore().imageById[id];
  // A shown image keeps its kind, whichever encoding a copy arrives in.
  if (cached instanceof DicomCineImage)
    return keptClipCandidate(update, cached);
  const clip = cached ? undefined : cineMember(update);
  if (clip) return cineCandidate(id, clip);
  const record = volumeRecord(update);
  const shown = cached instanceof DicomVolumeImage ? cached : undefined;
  if (
    cached &&
    update.unchanged &&
    !(shown && resuppliesUnloaded(shown, update.members))
  )
    return { kind: 'keep', id, record };
  return {
    kind: 'dicom',
    id,
    record,
    shown,
    fill: fillFor(update, shown?.getVolume()),
  };
}

type CommitTarget = {
  _updateDatabase: (
    patient: PatientInfo,
    study: StudyInfo,
    volume: VolumeInfo
  ) => void;
};

const UNSOUND_TITLE = 'A DICOM series did not load as one sound volume';

// What each volume was last warned about, kept outside reactive state like
// the registry below, so a re-import raises only what is new.
const warned = new WeakMap<object, Map<string, ReadonlySet<string>>>();

/** The volume's warnings it was not warned about last time, now recorded. */
function unwarned(store: object, id: string, warnings: string[]) {
  const byVolume = warned.get(store) ?? new Map<string, ReadonlySet<string>>();
  warned.set(store, byVolume);
  const before = byVolume.get(id);
  byVolume.set(id, new Set(warnings));
  return warnings.filter((warning) => !before?.has(warning));
}

/**
 * The planner's and the allocation's warnings about a volume, keyed without
 * its name, which a later import of the series may change.
 */
const volumeNotices = (warnings: string[], image: unknown, name: string) => [
  ...warnings.map((warning) => ({
    key: warning,
    title: UNSOUND_TITLE,
    details: `${name} ${warning}`,
  })),
  ...(image instanceof DicomVolumeImage
    ? (image.getVolume()?.warnings ?? [])
    : []
  ).map(([title, details]) => ({
    key: `${title}\n${details}`,
    title,
    details: `${name}: ${details}`,
  })),
];

/** Puts a candidate's image in the cache, reusing the one it replaces. */
function showCandidate(
  candidate: Exclude<Candidate, { kind: 'keep' }>,
  { createImage }: Required<ImportInstancesDeps>
) {
  const cache = useImageCacheStore();
  const { id } = candidate;
  if (candidate.kind === 'cine') {
    cache.addProgressiveImage(candidate.image, { id });
    return candidate.image;
  }
  const image = candidate.shown ?? createImage(id);
  candidate.fill(image);
  if (candidate.shown) image.startLoad();
  else cache.addProgressiveImage(image, { id });
  return image;
}

function commitCandidate(
  store: CommitTarget,
  candidate: Candidate,
  context: Required<ImportInstancesDeps>
) {
  const { patient, study, volume, warnings } = candidate.record;
  const name = getDisplayName(volume);
  store._updateDatabase(patient, study, volume);
  const image =
    candidate.kind === 'keep'
      ? useImageCacheStore().imageById[candidate.id]
      : showCandidate(candidate, context);
  const notices = volumeNotices(warnings, image, name);
  const keys = notices.map(({ key }) => key);
  const fresh = new Set(unwarned(store, candidate.id, keys));
  notices.forEach(({ key, title, details }) => {
    if (fresh.has(key)) context.warn(title, details);
  });
  image?.setName(name);
  // Only a resupplied clip has new bytes to read; restarting any other kept
  // image would re-read what already failed.
  if (
    candidate.kind === 'keep' &&
    candidate.clip &&
    image instanceof DicomCineImage
  ) {
    image.resupply(candidate.clip);
    image.startLoad();
  }
}

const reportConflicts = (uids: string[], warn: Warn) => {
  if (uids.length === 0) return;
  warn(
    'DICOM instances share an identifier',
    'Files with conflicting metadata reuse SOP Instance UID(s): ' +
      uids.join(', ') +
      '. Only the first copy was retained. Check the source files before saving the session.'
  );
};

// Loaded slices go on reading their own copies, so a copy the batch brings
// for one only fills in what has not loaded.
const loadedIdentities = () =>
  new Set(
    Object.values(useImageCacheStore().imageById)
      .flatMap((image) => {
        if (image instanceof DicomCineImage)
          return image.isLoaded() ? [image.getInstance()] : [];
        if (!(image instanceof DicomVolumeImage)) return [];
        const volume = image.getVolume();
        if (!volume) return image.isLoaded() ? image.getInstances() : [];
        return volume.members.filter((_, index) => memberLoaded(volume, index));
      })
      .map(instanceIdentity)
  );

// Kept outside reactive state: a fresh pinia plans from nothing.
const registries = new WeakMap<object, RegistryState>();

const registryOf = (store: object) => registries.get(store) ?? emptyRegistry;

export const useDICOMStore = defineStore('dicom', {
  state: (): State => ({
    patientInfo: new Map(),
    patientStudies: new Map(),
    studyInfo: new Map(),
    studyVolumes: new Map(),
    volumeInfo: {},
    volumeStudy: {},
    studyPatient: new Map(),
  }),
  getters: {
    /** A DICOM volume's info with its study's and patient's. */
    volumeRecords: (state) => (volumeKey: string) => {
      if (!(volumeKey in state.volumeInfo)) return undefined;
      const studyKey = state.volumeStudy[volumeKey];
      return {
        volume: state.volumeInfo[volumeKey],
        study: state.studyInfo.get(studyKey)!,
        patient: state.patientInfo.get(state.studyPatient.get(studyKey)!)!,
      };
    },
  },
  actions: {
    /**
     * Plans, allocates and publishes each series of the batch in one
     * synchronous step. A series that fails to plan or allocate fails whole,
     * and nothing computed for a series is assigned until all of it plans.
     */
    importInstances(
      instances: Instance[],
      deps: ImportInstancesDeps = {}
    ): ImportInstancesResult {
      const createImage =
        deps.createImage ??
        ((id: string) =>
          new DicomVolumeImage({ focus: () => viewedSlice(id) }));
      const warn = deps.warn ?? surfaceWarning;
      const savedVolumes = deps.savedVolumes ?? [];
      const results = [
        ...groupBy(instances, (instance) => seriesKeyOf(instance.dataset)),
      ].map(([, batch]): ImportInstancesResult => {
        try {
          return this._commitSeries(batch, {
            createImage,
            warn,
            savedVolumes,
          });
        } catch (error) {
          return {
            volumes: {},
            supplied: {},
            failures: [{ error: ensureError(error), instances: batch }],
          };
        }
      });
      return {
        volumes: Object.fromEntries(
          results.flatMap(({ volumes }) => Object.entries(volumes))
        ),
        supplied: Object.fromEntries(
          results.flatMap(({ supplied }) => Object.entries(supplied))
        ),
        failures: results.flatMap(({ failures }) => failures),
      };
    },

    _commitSeries(
      batch: Instance[],
      context: Required<ImportInstancesDeps>
    ): ImportInstancesResult {
      const { state, updates, conflictingInstanceUids } = registerInstances(
        registryOf(this),
        batch,
        context.savedVolumes,
        loadedIdentities()
      );
      const candidates = updates.map(planCandidate);
      registries.set(this, state);
      const batchCopy = new Map(
        [...batch]
          .reverse()
          .map((instance) => [instanceIdentity(instance), instance])
      );
      candidates.forEach((candidate) =>
        commitCandidate(this, candidate, context)
      );
      this._listInOrder(collectionOrder(state, seriesKeyOf(batch[0].dataset)));
      reportConflicts(conflictingInstanceUids, context.warn);
      return {
        volumes: Object.fromEntries(
          updates.map(({ id, members }) => [id, members])
        ),
        supplied: Object.fromEntries(
          updates.map(({ id, members }) => [
            id,
            members.flatMap(
              (member) => batchCopy.get(instanceIdentity(member)) ?? []
            ),
          ])
        ),
        failures: [],
      };
    },

    _updateDatabase(
      patient: PatientInfo,
      study: StudyInfo,
      volume: VolumeInfo
    ) {
      const patientKey = patient.PatientID;
      const studyKey = study.StudyInstanceUID;
      const volumeKey = volume.VolumeID;

      if (!this.studyInfo.has(studyKey)) {
        if (!this.patientInfo.has(patientKey)) {
          this.patientInfo.set(patientKey, patient);
          this.patientStudies.set(patientKey, []);
        }
        this.studyInfo.set(studyKey, study);
        this.studyVolumes.set(studyKey, []);
        this.studyPatient.set(studyKey, patientKey);
        this.patientStudies.get(patientKey)!.push(studyKey);
      }

      if (!(volumeKey in this.volumeInfo)) {
        this.volumeStudy[volumeKey] = studyKey;
        this.studyVolumes.get(studyKey)!.push(volumeKey);
      }
      // A re-import grows the membership, so the record is rewritten.
      this.volumeInfo[volumeKey] = volume;
    },

    /** Puts a series' volumes in `order`, in the places its study lists them. */
    _listInOrder(order: string[]) {
      const listed = order.filter((id) => id in this.volumeInfo);
      if (listed.length === 0) return;
      const studyKey = this.volumeStudy[listed[0]];
      const inSeries = new Set(listed);
      const queue = [...listed];
      this.studyVolumes.set(
        studyKey,
        this.studyVolumes
          .get(studyKey)!
          .map((id) => (inSeries.has(id) ? queue.shift()! : id))
      );
    },

    // You should probably call datasetStore.remove instead as this does not
    // remove files/images/layers associated with the volume
    deleteVolume(volumeKey: string) {
      registries.set(this, forgetCollection(registryOf(this), volumeKey));
      warned.get(this)?.delete(volumeKey);

      if (volumeKey in this.volumeInfo) {
        const studyKey = this.volumeStudy[volumeKey];
        delete this.volumeInfo[volumeKey];
        delete this.volumeStudy[volumeKey];

        const studyVolumes = this.studyVolumes.get(studyKey)!;
        removeFromArray(studyVolumes, volumeKey);
        if (studyVolumes.length === 0) {
          this._deleteStudy(studyKey);
        }
      }
    },

    _deleteStudy(studyKey: string) {
      if (this.studyInfo.has(studyKey)) {
        const patientKey = this.studyPatient.get(studyKey)!;
        this.studyInfo.delete(studyKey);
        this.studyPatient.delete(studyKey);

        [...this.studyVolumes.get(studyKey)!].forEach((volumeKey) =>
          this.deleteVolume(volumeKey)
        );
        this.studyVolumes.delete(studyKey);

        const patientStudies = this.patientStudies.get(patientKey)!;
        removeFromArray(patientStudies, studyKey);
        if (patientStudies.length === 0) {
          this._deletePatient(patientKey);
        }
      }
    },

    _deletePatient(patientKey: string) {
      if (this.patientInfo.has(patientKey)) {
        this.patientInfo.delete(patientKey);

        [...this.patientStudies.get(patientKey)!].forEach((studyKey) =>
          this._deleteStudy(studyKey)
        );
        this.patientStudies.delete(patientKey);
      }
    },
  },
});
