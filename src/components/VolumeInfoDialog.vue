<script setup lang="ts">
import CloseableDialog from '@/src/components/CloseableDialog.vue';
import VolumeInfoCard from '@/src/components/VolumeInfoCard.vue';
import { useDataBrowserStore } from '@/src/store/data-browser';

const browser = useDataBrowserStore();
</script>

<template>
  <closeable-dialog
    :model-value="!!browser.infoImageID"
    max-width="760px"
    scrollable
    @update:model-value="!$event && (browser.infoImageID = undefined)"
  >
    <!-- Unmounting on close drops the filter and the parsed data set. -->
    <volume-info-card
      v-if="browser.infoImageID"
      :key="browser.infoImageID"
      :image-id="browser.infoImageID"
    />
  </closeable-dialog>
</template>
