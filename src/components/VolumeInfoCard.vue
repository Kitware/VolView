<script setup lang="ts">
import { computed, ref } from 'vue';
import { listDataset } from '@/src/dicom/core/metadata/datasetListing';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useImageCacheStore } from '@/src/store/image-cache';

const props = defineProps<{ imageId: string }>();

const cache = useImageCacheStore();
const dicomStore = useDICOMStore();

const image = computed(() => cache.imageById[props.imageId]);
const metadata = computed(() => image.value.getImageMetadata());

const format = (value: number) => Number(value.toPrecision(7)).toString();
const triple = (values: ArrayLike<number>) =>
  Array.from(values, format).join(', ');
const AXES = ['X', 'Y', 'Z'] as const;

const dicomRows = computed(() => {
  const records = dicomStore.volumeRecords(props.imageId);
  if (!records) return [];
  const { volume, study, patient } = records;
  return [
    ['Patient ID', patient.PatientID],
    ['Study ID', study.StudyID],
    ['Study date', study.StudyDate],
    ['Study description', study.StudyDescription],
    ['Series number', volume.SeriesNumber],
    ['Series description', volume.SeriesDescription],
    ['Scan', volume.splitLabel],
    ['Modality', volume.Modality],
    [
      volume.kind === 'cine' ? 'Frames' : 'Slices',
      volume.kind === 'segmentation' ? undefined : volume.NumberOfSlices,
    ],
  ].filter(([, value]) => value !== undefined && value !== '');
});

const geometryRows = computed(() => {
  const meta = metadata.value;
  return [
    ['Dimensions', triple(meta.dimensions)],
    ['Origin', triple(meta.origin)],
    ...AXES.map((axis, index) => [
      `${axis} direction`,
      triple(meta.orientation.slice(index * 3, index * 3 + 3)),
    ]),
  ];
});

const sections = computed(() =>
  [
    { title: 'Patient and study', rows: dicomRows.value },
    { title: 'Geometry', rows: geometryRows.value },
  ].filter(({ rows }) => rows.length > 0)
);

const spacingRows = computed(() => {
  const meta = metadata.value;
  return AXES.map((label, index) => ({
    label,
    step: format(meta.spacing[index]),
    singleton: meta.dimensions[index] === 1,
  }));
});

const firstInstance = computed(() => image.value.getInstances()[0]);
const allTagRows = computed(() =>
  firstInstance.value ? listDataset(firstInstance.value.dataset) : []
);
// The field's clear button sets null.
const tagFilter = ref<string | null>('');
const tagRows = computed(() => {
  const needle = (tagFilter.value ?? '').trim().toLowerCase();
  const rows = allTagRows.value;
  if (needle === '') return rows;
  return rows.filter((row) =>
    [row.tag, row.name, row.value].some((text) =>
      text.toLowerCase().includes(needle)
    )
  );
});
</script>

<template>
  <v-card data-testid="volume-info">
    <v-card-title class="text-truncate info-text pr-14">{{
      metadata.name
    }}</v-card-title>
    <v-card-text class="info-text">
      <template v-for="section in sections" :key="section.title">
        <div class="text-subtitle-1 font-weight-bold">{{ section.title }}</div>
        <v-table density="compact" class="mb-4">
          <tbody>
            <tr
              v-for="[label, value] in section.rows"
              :key="label"
              :data-testid="`volume-info-${label}`"
            >
              <td class="label">{{ label }}</td>
              <td>{{ value }}</td>
            </tr>
          </tbody>
        </v-table>
      </template>

      <div class="text-subtitle-1 font-weight-bold">Spacing</div>
      <v-table density="compact">
        <thead>
          <tr>
            <th>Axis</th>
            <th>Step</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in spacingRows"
            :key="row.label"
            :data-testid="`spacing-axis-${row.label}`"
          >
            <td>
              {{ row.label }}
              <div v-if="row.singleton" class="text-caption">One sample</div>
            </td>
            <td>{{ row.step }}</td>
          </tr>
        </tbody>
      </v-table>

      <v-expansion-panels v-if="firstInstance" class="mt-4">
        <v-expansion-panel data-testid="volume-info-tags">
          <v-expansion-panel-title>
            DICOM tags of the first instance
          </v-expansion-panel-title>
          <v-expansion-panel-text>
            <p class="mb-2">
              Transfer syntax:
              {{ firstInstance.transferSyntaxUid ?? 'Unknown' }}. Private tags
              are not read.
            </p>
            <v-text-field
              v-model="tagFilter"
              label="Filter tags"
              density="compact"
              hide-details
              clearable
              class="mb-2"
            />
            <v-table density="compact" class="tags">
              <thead>
                <tr>
                  <th>Tag</th>
                  <th>Name</th>
                  <th>VR</th>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="(row, index) in tagRows"
                  :key="index"
                  data-testid="volume-info-tag"
                >
                  <td class="text-no-wrap">
                    <span :style="{ paddingLeft: `${row.depth}em` }">
                      {{ row.tag }}
                    </span>
                  </td>
                  <td>{{ row.name }}</td>
                  <td>{{ row.vr }}</td>
                  <td class="value">{{ row.value }}</td>
                </tr>
              </tbody>
            </v-table>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>
    </v-card-text>
  </v-card>
</template>

<style scoped>
.info-text {
  user-select: text;
}

.label {
  width: 40%;
}

.tags .value {
  word-break: break-all;
}
</style>
