import { defineStore } from 'pinia';
import {
  ANONYMOUS_PATIENT,
  ANONYMOUS_PATIENT_ID,
  PatientInfo,
  StudyInfo,
  VolumeInfo,
} from '../datasets-dicom';
import { pick, removeFromArray } from '../../utils';
import { Instance } from '../../core/dicom-web-api';

interface InstanceInfo {
  SopInstanceUID: string;
  InstanceNumber: string;
  Rows: number;
  Columns: number;
}

// DICOMweb series listings carry no Photometric Interpretation.
type VolumeInfoForUi = Omit<VolumeInfo, 'layers' | 'PhotometricInterpretation'>;

interface State {
  // volume invalidation information
  needsRebuild: Record<string, boolean>;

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
  volumeInfo: Record<string, VolumeInfoForUi>;
  // volumeKey -> array of instanceKeys
  volumeInstances: Record<string, string[]>;

  // instanceKey -> instance info
  instanceInfo: Record<string, InstanceInfo>;

  // parent pointers
  // instanceKey -> volumeKey
  instanceVolume: Record<string, string>;
  // volumeKey -> studyKey
  volumeStudy: Record<string, string>;
  // studyKey -> patientKey
  studyPatient: Map<string, string>;
}

// The index has no slot for a series without its study, or an instance
// without its series.
const hasParentUids = (info: Instance) =>
  (!info.SeriesInstanceUID || !!info.StudyInstanceUID) &&
  (!info.SopInstanceUID || !!info.SeriesInstanceUID);

export const useDicomMetaStore = defineStore('dicom-meta', {
  state: (): State => ({
    patientInfo: new Map(),
    patientStudies: new Map(),
    studyInfo: new Map(),
    studyVolumes: new Map(),
    volumeInfo: {},
    volumeInstances: {},
    instanceInfo: {},
    instanceVolume: {},
    volumeStudy: {},
    studyPatient: new Map(),
    needsRebuild: {},
  }),
  actions: {
    importMeta(info: Instance) {
      if (!hasParentUids(info)) return;
      const patient = {
        PatientID: info.PatientID || ANONYMOUS_PATIENT_ID,
        PatientName: info.PatientName || ANONYMOUS_PATIENT,
        PatientBirthDate: info.PatientBirthDate || '',
        PatientSex: info.PatientSex || '',
      };

      const study = pick(
        info,
        'StudyID',
        'StudyInstanceUID',
        'StudyDate',
        'StudyTime',
        'AccessionNumber',
        'StudyDescription'
      );

      const volumeInfo = {
        ...pick(
          info,
          'Modality',
          'SeriesInstanceUID',
          'SeriesNumber',
          'SeriesDescription',
          'WindowLevel',
          'WindowWidth'
        ),
        NumberOfSlices: 0, // incremented later
        VolumeID: info.SeriesInstanceUID,
      };

      const instanceInfo = {
        ...pick(info, 'SopInstanceUID', 'InstanceNumber'),
        Rows: Number.parseInt(info.Rows, 10),
        Columns: Number.parseInt(info.Columns, 10),
      };

      this._updateDatabase(patient, study, volumeInfo, instanceInfo);
    },

    deleteVolume(volumeKey: string) {
      if (volumeKey in this.volumeInfo) {
        const studyKey = this.volumeStudy[volumeKey];
        delete this.volumeInfo[volumeKey];
        delete this.volumeStudy[volumeKey];

        const studyVolumes = this.studyVolumes.get(studyKey)!;
        removeFromArray(studyVolumes, volumeKey);
        if (studyVolumes.length === 0) {
          this.deleteStudy(studyKey);
        }
      }
    },

    deleteStudy(studyKey: string) {
      if (this.studyInfo.has(studyKey)) {
        const patientKey = this.studyPatient.get(studyKey)!;
        this.studyInfo.delete(studyKey);
        this.studyPatient.delete(studyKey);

        this.studyVolumes.delete(studyKey);

        const patientStudies = this.patientStudies.get(patientKey)!;
        removeFromArray(patientStudies, studyKey);
        if (patientStudies.length === 0) {
          this.deletePatient(patientKey);
        }
      }
    },

    deletePatient(patientKey: string) {
      if (this.patientInfo.has(patientKey)) {
        this.patientInfo.delete(patientKey);

        [...this.patientStudies.get(patientKey)!].forEach((studyKey) =>
          this.deleteStudy(studyKey)
        );
        this.patientStudies.delete(patientKey);
      }
    },

    _updateDatabase(
      patient: PatientInfo,
      study: StudyInfo,
      volume: VolumeInfoForUi,
      instance: InstanceInfo
    ) {
      const patientKey = patient.PatientID;
      if (patientKey !== '' && !this.patientInfo.has(patientKey)) {
        this.patientInfo.set(patientKey, patient);
        this.patientStudies.set(patientKey, []);
      }

      const studyKey = study.StudyInstanceUID;
      if ((studyKey ?? '') !== '' && !this.studyInfo.has(studyKey)) {
        this.studyInfo.set(studyKey, study);
        this.studyVolumes.set(studyKey, []);
        this.studyPatient.set(studyKey, patientKey);
        this.patientStudies.get(patientKey)!.push(studyKey);
      }

      const volumeKey = volume.VolumeID;
      if (volumeKey && !(volumeKey in this.volumeInfo)) {
        this.volumeInfo[volumeKey] = volume;
        this.volumeInstances[volumeKey] = [];
        this.volumeStudy[volumeKey] = studyKey;
        this.studyVolumes.get(studyKey)!.push(volumeKey);
      }

      const instanceKey = instance.SopInstanceUID;
      if (instanceKey && !(instanceKey in this.instanceInfo)) {
        this.instanceInfo[instanceKey] = instance;
        this.instanceVolume[instanceKey] = volumeKey;
        this.volumeInstances[volumeKey].push(instanceKey);

        this.volumeInfo[volumeKey].NumberOfSlices += 1;
      }

      // Clean orphaned patients. Anonymous Patient loses its only study
      // when slices are loaded with full DICOM tags. Study was anonymous
      // because url deep linked into a study
      [...this.patientStudies].forEach(([key, studies]) => {
        if (studies.length === 0) {
          this.deletePatient(key);
        }
      });
    },
  },
});
