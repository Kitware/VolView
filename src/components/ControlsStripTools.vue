<template>
  <item-group
    mandatory
    :model-value="currentTool"
    @update:model-value="setCurrentTool($event)"
  >
    <div class="my-1 tool-separator" />
    <groupable-item
      v-slot:default="{ active, toggle }"
      :value="Tools.WindowLevel"
    >
      <ReasonedAction
        location="end"
        :reason="toolUnavailableReason(Tools.WindowLevel)"
        data-testid="windowing-tool"
        v-slot="{ disabled }"
      >
        <menu-control-button
          icon="mdi-circle-half-full"
          :name="`Window & Level [${nameToShortcut['Window & Level']}]`"
          :active="active"
          :disabled="disabled"
          @click="toggle"
        >
          <window-level-controls />
        </menu-control-button>
      </ReasonedAction>
    </groupable-item>
    <template v-for="(group, index) in buttonToolGroups" :key="index">
      <div v-if="index" class="my-1 tool-separator" />
      <groupable-item
        v-for="tool in group"
        :key="tool.value"
        v-slot:default="{ active, toggle }"
        :value="tool.value"
      >
        <ReasonedAction
          location="end"
          :reason="toolUnavailableReason(tool.value)"
          v-slot="{ disabled }"
        >
          <control-button
            :icon="tool.icon"
            :name="`${tool.name} [${nameToShortcut[tool.name]}]`"
            :buttonClass="['tool-btn', active ? 'tool-btn-selected' : '']"
            :disabled="disabled"
            @click="toggle"
          />
        </ReasonedAction>
      </groupable-item>
    </template>

    <div class="my-1 tool-separator" />
    <groupable-item v-slot:default="{ active, toggle }" :value="Tools.Crop">
      <ReasonedAction
        location="end"
        :reason="toolUnavailableReason(Tools.Crop)"
        v-slot="{ disabled }"
      >
        <menu-control-button
          icon="mdi-crop"
          :name="`Crop [${nameToShortcut['Crop']}]`"
          :active="active"
          :disabled="disabled"
          @click="toggle"
        >
          <crop-controls />
        </menu-control-button>
      </ReasonedAction>
    </groupable-item>
    <div class="my-1 tool-separator" />
    <reset-views />
  </item-group>
</template>

<script lang="ts">
import { computed, defineComponent, watch } from 'vue';
import { Tools } from '@/src/store/tools/types';
import ControlButton from '@/src/components/ControlButton.vue';
import ReasonedAction from '@/src/components/ReasonedAction.vue';
import ItemGroup from '@/src/components/ItemGroup.vue';
import GroupableItem from '@/src/components/GroupableItem.vue';
import { useToolStore } from '@/src/store/tools';
import MenuControlButton from '@/src/components/MenuControlButton.vue';
import CropControls from '@/src/components/tools/crop/CropControls.vue';
import ResetViews from '@/src/components/tools/ResetViews.vue';
import WindowLevelControls from '@/src/components/tools/windowing/WindowLevelControls.vue';
import {
  actionToKey,
  readableBinding,
  useActionHeld,
} from '@/src/composables/useKeyboardShortcuts';

const navigationTools = [
  { value: Tools.Pan, icon: 'mdi-cursor-move', name: 'Pan' },
  { value: Tools.Zoom, icon: 'mdi-magnify-plus-outline', name: 'Zoom' },
  { value: Tools.Crosshairs, icon: 'mdi-crosshairs', name: 'Crosshairs' },
] as const;
const annotationTools = [
  { value: Tools.Select, icon: 'mdi-cursor-default', name: 'Select' },
  { value: Tools.Paint, icon: 'mdi-brush', name: 'Paint' },
  { value: Tools.Rectangle, icon: 'mdi-vector-square', name: 'Rectangle' },
  { value: Tools.Polygon, icon: 'mdi-pentagon-outline', name: 'Polygon' },
  { value: Tools.Ruler, icon: 'mdi-ruler', name: 'Ruler' },
] as const;
const buttonToolGroups = [navigationTools, annotationTools];

export default defineComponent({
  components: {
    ControlButton,
    ReasonedAction,
    MenuControlButton,
    ItemGroup,
    GroupableItem,
    CropControls,
    ResetViews,
    WindowLevelControls,
  },
  setup() {
    const toolStore = useToolStore();
    const currentTool = computed(() => toolStore.currentTool);

    const enableTempCrosshairs = useActionHeld('temporaryCrosshairs');

    watch(enableTempCrosshairs, (enable) => {
      if (enable) toolStore.activateTemporaryCrosshairs();
      else toolStore.deactivateTemporaryCrosshairs();
    });

    // Rename the computed property to map tool names to their keyboard shortcuts
    const nameToShortcut = computed(() => {
      const keyMap = actionToKey.value;
      return {
        'Window & Level': readableBinding(keyMap.windowLevel),
        Pan: readableBinding(keyMap.pan),
        Zoom: readableBinding(keyMap.zoom),
        Crosshairs: readableBinding(keyMap.crosshairs),
        Select: readableBinding(keyMap.select),
        Paint: readableBinding(keyMap.paint),
        Rectangle: readableBinding(keyMap.rectangle),
        Polygon: readableBinding(keyMap.polygon),
        Ruler: readableBinding(keyMap.ruler),
        Crop: readableBinding(keyMap.crop),
      };
    });

    return {
      currentTool,
      setCurrentTool: toolStore.setCurrentTool,
      toolUnavailableReason: toolStore.toolUnavailableReason,
      Tools,
      nameToShortcut,
      buttonToolGroups,
    };
  },
});
</script>

<style>
.tool-btn-selected {
  background-color: rgb(var(--v-theme-primary-darken-1));
  color: rgb(var(--v-theme-on-primary-darken-1));
}
</style>

<style scoped>
.tool-separator {
  width: 75%;
  height: 1px;
  border: none;
  border-top: 1px solid rgba(var(--v-theme-on-surface), 0.3);
}
</style>
