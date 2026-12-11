<script setup lang="ts">
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useDataBrowserStore } from '@/src/store/data-browser';
import { Maybe } from '@/src/types';
import { computed, toRef } from 'vue';

interface Props {
  imageId: Maybe<string>;
}

const props = defineProps<Props>();
const imageId = toRef(props, 'imageId');

const dicomStore = useDICOMStore();
const dataBrowserStore = useDataBrowserStore();
const dicomInfo = computed(
  () => imageId.value && dicomStore.volumeRecords(imageId.value)
);
</script>

<template>
  <v-menu
    open-on-hover
    location="bottom left"
    v-if="imageId"
    :disabled="!dicomInfo"
    max-width="300px"
  >
    <template v-slot:activator="{ props }">
      <v-btn
        v-bind="props"
        icon
        size="x-small"
        variant="text"
        color="white"
        class="pointer-events-all volume-info-trigger"
        aria-label="Image info"
        data-testid="view-info-button"
        @click.stop="dataBrowserStore.infoImageID = imageId"
      >
        <v-icon size="small" icon="mdi-information-outline" />
      </v-btn>
    </template>
    <v-list v-if="dicomInfo" class="dicom-info-menu">
      <v-list-item>
        <v-list-item-title class="font-weight-bold">
          PATIENT / CASE
        </v-list-item-title>
        <v-divider />
        <v-list-item-title>
          ID: {{ dicomInfo.patient.PatientID }}
        </v-list-item-title>
      </v-list-item>
      <v-list-item>
        <v-list-item-title class="font-weight-bold"> STUDY </v-list-item-title>
        <v-divider />
        <v-list-item-title>
          ID: {{ dicomInfo.study.StudyID }}
        </v-list-item-title>
        <v-list-item-title>
          {{ dicomInfo.study.StudyDescription }}
        </v-list-item-title>
      </v-list-item>
      <v-list-item>
        <v-list-item-title class="font-weight-bold"> SERIES </v-list-item-title>
        <v-divider />
        <v-list-item-title>
          Series #: {{ dicomInfo.volume.SeriesNumber }}
        </v-list-item-title>
        <v-list-item-title>
          {{ dicomInfo.volume.SeriesDescription }}
        </v-list-item-title>
      </v-list-item>
    </v-list>
  </v-menu>
</template>

<style scoped src="@/src/components/styles/utils.css"></style>
<style scoped>
.dicom-info-menu {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.3);
  user-select: text;
}

/* Keeps the glyph at the cell's 4px inset from the view edge. */
.volume-info-trigger {
  width: 20px;
  height: 20px;
  margin: -4px;
  text-shadow: none;
  letter-spacing: normal;
}
</style>
