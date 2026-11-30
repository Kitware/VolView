import { defineStore } from 'pinia';
import { ref } from 'vue';
import { onImageDeleted } from '@/src/composables/onImageDeleted';
import type { Maybe } from '@/src/types';

export const useDataBrowserStore = defineStore('data-browser', () => {
  const hideSampleData = ref(import.meta.env.VITE_SHOW_SAMPLE_DATA !== 'true');
  /** The image whose Info dialog is open. */
  const infoImageID = ref<Maybe<string>>();

  onImageDeleted((deletedIDs) => {
    const id = infoImageID.value;
    if (id && deletedIDs.includes(id)) infoImageID.value = undefined;
  });

  return {
    hideSampleData,
    infoImageID,
  };
});
