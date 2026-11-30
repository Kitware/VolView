import { cachedBy, numberOr } from '@/src/dicom/core/utils';
import { defineStore } from 'pinia';
import { toRaw } from 'vue';
import {
  allocateVolume,
  type Volume,
} from '@/src/dicom/core/volume/allocateVolume';
import {
  collectionOrder,
  emptyRegistry,
  forgetCollection,
  instanceIdentity,
  registerSeries,
  savedVolumeIndex,
  seriesBatches,
  type InstanceCollectionUpdate,
  type RegistryState,
  type SeriesRegistration,
} from '@/src/dicom/core/collections/instanceRegistry';
import { getDatasetText } from '@/src/dicom/core/metadata/datasetAccess';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { getFrameText } from '@/src/dicom/core/metadata/functionalGroups';
import { frameCount } from '@/src/dicom/core/pixels/pixelDecoder';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { useImageCacheStore } from '@/src/store/image-cache';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import DicomCineImage from '@/src/core/cine/DicomCineImage';
import { isCineInstance } from '@/src/core/cine/cineInstance';
import { surfaceWarning } from '@/src/store/messages';
import { viewedSlice } from '@/src/store/dicom-viewed-slice';
import { ensureError, removeFromArray } from '../utils';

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
  // Collection ID to the batch's copies it took, in member order, which a
  // member whose slices loaded does not read. A copy kept out as conflicting
  // is not among them.
  supplied: Record<string, readonly Instance[]>;
  // What did not commit: the batch's instances of each series that failed.
  failures: { error: Error; instances: Instance[] }[];
  // Indices into `savedVolumes` of the saved volumes whose members all landed
  // in one volume that also holds other members.
  enclosedSavedVolumes: number[];
};

type CommitContext = Required<
  Pick<ImportInstancesDeps, 'createImage' | 'warn'>
>;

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
 * that a cine clip which has not loaded reads instead, and `reread` saying
 * the batch brought the collection again; `fill` gives a DICOM image its new
 * volume or SEG object.
 */
type Candidate = { id: string; record: DatabaseRecord } & (
  | { kind: 'keep'; clip?: Instance; reread?: boolean }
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
  const image = new DicomCineImage(clip);
  const record = cineRecord(id, clip, image.getNumberOfFrames());
  return { kind: 'cine', id, record, image };
}

function keptClipCandidate(
  update: InstanceCollectionUpdate,
  clip: Instance,
  image: DicomCineImage
): Candidate {
  const { id } = update;
  return {
    kind: 'keep',
    id,
    record: cineRecord(id, clip, image.getNumberOfFrames()),
    ...(update.resupplied ? { clip } : {}),
  };
}

function fillFor(update: InstanceCollectionUpdate, previous?: Volume) {
  if (isSegmentation(update))
    return (image: DicomVolumeImage) =>
      image.setSegmentation(update.members[0]);
  const volume = allocateVolume(update, previous);
  return (image: DicomVolumeImage) => image.setVolume(volume);
}

/**
 * The next value of one planned collection. Pure apart from reading the
 * cache. Its kind follows from its members alone, so an image of the other
 * kind under its ID is replaced.
 */
function planCandidate(update: InstanceCollectionUpdate): Candidate {
  const { id } = update;
  const cached = useImageCacheStore().imageById[id];
  const clip = cineMember(update);
  if (clip)
    return cached instanceof DicomCineImage
      ? keptClipCandidate(update, clip, cached)
      : cineCandidate(id, clip);
  const record = volumeRecord(update);
  const shown = cached instanceof DicomVolumeImage ? cached : undefined;
  if (shown && update.unchanged && !update.resupplied)
    return { kind: 'keep', id, record, reread: update.supplied.length > 0 };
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

// Module level, so an image's focus callback holds only its ID and not the
// scope of the import that created it.
const createVolumeImage = (id: string) =>
  new DicomVolumeImage({ focus: () => viewedSlice(id) });

// A series without a Series Number lists after those with one.
const seriesNumberOf = ({ SeriesNumber }: VolumeInfo) =>
  numberOr(SeriesNumber, Infinity);

// The volumes of one series compare equal, so a stable sort keeps them
// together in the order they were listed.
const compareSeries = (left: VolumeInfo, right: VolumeInfo) =>
  seriesNumberOf(left) - seriesNumberOf(right) ||
  Number(left.SeriesInstanceUID > right.SeriesInstanceUID) -
    Number(left.SeriesInstanceUID < right.SeriesInstanceUID);

type SideState = {
  registry: RegistryState;
  warned: Map<string, ReadonlySet<string>>;
};

// Kept outside reactive state: a fresh pinia plans from nothing, and a
// re-import raises only the warnings that are new.
const sideStates = cachedBy<object, SideState>(() => ({
  registry: emptyRegistry,
  warned: new Map(),
}));

// Keyed by the raw store: Pinia's development build runs each action with a
// new proxy of the store as `this`.
const sideStateOf = (store: object) => sideStates(toRaw(store));

/** The volume's notices it was not warned about last time, now recorded. */
function unwarned<N extends { key: string }>(
  store: object,
  id: string,
  notices: N[]
) {
  const byVolume = sideStateOf(store).warned;
  const before = byVolume.get(id);
  byVolume.set(id, new Set(notices.map(({ key }) => key)));
  return notices.filter(({ key }) => !before?.has(key));
}

/** A volume, SEG or cine clip image, which says what it warns of and keeps. */
const isDicomImage = (
  image: unknown
): image is DicomVolumeImage | DicomCineImage =>
  image instanceof DicomVolumeImage || image instanceof DicomCineImage;

/**
 * The planner's and the image's warnings about a volume, keyed without its
 * name, which a later import of the series may change.
 */
const volumeNotices = (warnings: string[], image: unknown, name: string) => [
  ...warnings.map((warning) => ({
    key: warning,
    title: UNSOUND_TITLE,
    details: `${name} ${warning}`,
  })),
  ...(isDicomImage(image) ? image.warnings : []).map(([title, details]) => ({
    key: `${title}\n${details}`,
    title,
    details: `${name}: ${details}`,
  })),
];

/**
 * Puts a candidate's image in the cache, reusing the volume it replaces or
 * replacing an image of the other kind.
 */
function showCandidate(
  candidate: Exclude<Candidate, { kind: 'keep' }>,
  { createImage }: CommitContext
) {
  const cache = useImageCacheStore();
  const { id } = candidate;
  if (candidate.kind === 'cine') {
    cache.replaceProgressiveImage(candidate.image, { id });
    return candidate.image;
  }
  const image = candidate.shown ?? createImage(id);
  candidate.fill(image);
  if (candidate.shown) image.startLoad();
  else cache.replaceProgressiveImage(image, { id });
  return image;
}

function commitCandidate(
  store: CommitTarget,
  candidate: Candidate,
  context: CommitContext
) {
  const { patient, study, volume, warnings } = candidate.record;
  const name = getDisplayName(volume);
  // Shown before it is listed, so an image that cannot be shown is not listed.
  const image =
    candidate.kind === 'keep'
      ? useImageCacheStore().imageById[candidate.id]
      : showCandidate(candidate, context);
  store._updateDatabase(patient, study, volume);
  unwarned(store, candidate.id, volumeNotices(warnings, image, name)).forEach(
    ({ title, details }) => context.warn(title, details)
  );
  image?.setName(name);
  if (candidate.kind !== 'keep') return;
  // A resupplied clip reads its new copy.
  if (candidate.clip && image instanceof DicomCineImage) {
    image.resupply(candidate.clip);
    image.startLoad();
  }
  // A volume brought again reads the slices it failed again, since a failure
  // may not repeat: from the copies the re-import brings or, when it brings
  // the same objects, from the kept ones. A loading or loaded one goes on.
  if (candidate.reread && image instanceof DicomVolumeImage) image.startLoad();
}

const sopInstanceUidOf = ({ dataset }: Instance) =>
  getDatasetText(dataset, Tags.SOPInstanceUID);

/**
 * Tells the user which copies the registry kept out: those that reuse a SOP
 * Instance UID, by UID, and those read again from a file or URL that now holds
 * another image, by name.
 */
const reportConflicts = (conflicting: Instance[], warn: Warn) => {
  const uids = [
    ...new Set(conflicting.map(sopInstanceUidOf).filter((uid) => uid !== '')),
  ];
  if (uids.length > 0)
    warn(
      'DICOM instances share an identifier',
      'Files with conflicting metadata reuse SOP Instance UID(s): ' +
        uids.join(', ') +
        '. Only the first copy was retained. Check the source files before saving the session.'
    );
  const changed = conflicting
    .filter((instance) => sopInstanceUidOf(instance) === '')
    .map(({ source }) => source.name ?? 'A file without a SOP Instance UID');
  if (changed.length === 1)
    warn(
      'A DICOM file changed since it was first read',
      `${changed[0]} now holds a different image than when it was first ` +
        'read. The first copy was kept.'
    );
  else if (changed.length > 1)
    warn(
      'DICOM files changed since they were first read',
      `${changed.join(', ')} now hold different images than when they were ` +
        'first read. The first copy of each was kept.'
    );
};

// Loaded slices, and those a running load has yet to fail, go on reading
// their own copies, so a copy the batch brings for one only fills in what
// failed or never loaded, and the same files dropped again mid-load leave
// the load alone.
const keptIdentities = () =>
  new Set(
    Object.values(useImageCacheStore().imageById)
      .flatMap((image) => (isDicomImage(image) ? image.keptInstances() : []))
      .map(instanceIdentity)
  );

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
      const createImage = deps.createImage ?? createVolumeImage;
      const warn = deps.warn ?? surfaceWarning;
      const registration = {
        savedVolumeOf: savedVolumeIndex(deps.savedVolumes ?? []),
        // Committing one series leaves other series' kept members as they are.
        staying: keptIdentities(),
      };
      const results = [...seriesBatches(instances)].map(
        ([seriesKey, batch]): ImportInstancesResult => {
          try {
            return this._commitSeries(seriesKey, batch, registration, {
              createImage,
              warn,
            });
          } catch (error) {
            return {
              volumes: {},
              supplied: {},
              failures: [{ error: ensureError(error), instances: batch }],
              enclosedSavedVolumes: [],
            };
          }
        }
      );
      return {
        volumes: Object.fromEntries(
          results.flatMap(({ volumes }) => Object.entries(volumes))
        ),
        supplied: Object.fromEntries(
          results.flatMap(({ supplied }) => Object.entries(supplied))
        ),
        failures: results.flatMap(({ failures }) => failures),
        enclosedSavedVolumes: results
          .flatMap(({ enclosedSavedVolumes }) => enclosedSavedVolumes)
          .sort((a, b) => a - b),
      };
    },

    _commitSeries(
      seriesKey: string,
      batch: Instance[],
      registration: SeriesRegistration,
      context: CommitContext
    ): ImportInstancesResult {
      const side = sideStateOf(this);
      const { state, updates, conflicting, enclosedSavedVolumes } =
        registerSeries(side.registry, seriesKey, batch, registration);
      const candidates: Candidate[] = [];
      try {
        updates.forEach((update) => candidates.push(planCandidate(update)));
      } catch (error) {
        // A clip planned before the failure was never cached: free it here.
        candidates.forEach((candidate) => {
          if (candidate.kind === 'cine') candidate.image.dispose();
        });
        throw error;
      }
      side.registry = state;
      candidates.forEach((candidate) =>
        commitCandidate(this, candidate, context)
      );
      this._listInOrder(collectionOrder(state, seriesKey));
      reportConflicts(conflicting, context.warn);
      return {
        volumes: Object.fromEntries(
          updates.map(({ id, members }) => [id, members])
        ),
        supplied: Object.fromEntries(
          updates.map(({ id, supplied }) => [id, supplied])
        ),
        failures: [],
        enclosedSavedVolumes,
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

    /**
     * Puts a series' volumes in `order`, in the places its study lists them,
     * then lists the study's series by Series Number and Series Instance UID.
     */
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
          .sort((left, right) =>
            compareSeries(this.volumeInfo[left], this.volumeInfo[right])
          )
      );
    },

    // You should probably call datasetStore.remove instead as this does not
    // remove files/images/layers associated with the volume
    deleteVolume(volumeKey: string) {
      const side = sideStateOf(this);
      side.registry = forgetCollection(side.registry, volumeKey);
      side.warned.delete(volumeKey);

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
