<script setup lang="ts">
import { computed, shallowRef, useTemplateRef, watch } from 'vue';
import { onKeyStroke } from '@vueuse/core';
import type { Layout } from '@/src/types/layout';
import { useViewStore } from '@/src/store/views';
import { useToolStore } from '@/src/store/tools';
import { Tools } from '@/src/store/tools/types';
import {
  alignedDividers,
  axisOf,
  getLayoutDividers,
  getLayoutPanes,
  moveLayoutDividers,
  resetLayoutDividers,
  type Bounds,
  type LayoutDivider,
} from '@/src/utils/layoutEditing';
import LayoutGridItem from '@/src/components/LayoutGridItem.vue';

const props = defineProps<{ layout: Layout }>();
const viewStore = useViewStore();
const container = useTemplateRef<HTMLElement>('container');

type Capture = { pointerId: number; handle: HTMLElement };

const releaseCapture = ({ pointerId, handle }: Capture) => {
  if (handle.hasPointerCapture(pointerId))
    handle.releasePointerCapture(pointerId);
};

// A string compares equal across drags, so untouched panes skip re-rendering.
const percentStyle = ({ left, top, width, height }: Bounds) =>
  `left: ${left}%; top: ${top}%; width: ${width}%; height: ${height}%`;

// Dragging renders from a local draft; the store sees one commit on release.
type Drag = Capture & {
  dividers: LayoutDivider[];
  origin: number;
  container: { width: number; height: number };
  draft?: Layout;
};
const drag = shallowRef<Drag>();
const shown = computed(() => drag.value?.draft ?? props.layout);

const items = computed(() =>
  getLayoutPanes(shown.value).flatMap((pane) =>
    viewStore.getView(pane.viewId)
      ? [{ viewId: pane.viewId, style: percentStyle(pane) }]
      : []
  )
);

const dividerKey = (divider: LayoutDivider) =>
  `${divider.path.join('.')}:${divider.index}`;
const dragged = computed(
  () => new Set(drag.value?.dividers.map(dividerKey) ?? [])
);

const dividers = computed(() =>
  getLayoutDividers(shown.value).map((divider) => {
    const along = axisOf(divider.direction);
    const across = axisOf(divider.direction === 'row' ? 'column' : 'row');
    return {
      divider,
      key: dividerKey(divider),
      orientation:
        divider.direction === 'row'
          ? ('vertical' as const)
          : ('horizontal' as const),
      style: {
        [along.start]: `calc(${divider.position}% - var(--divider-size) / 2)`,
        [across.start]: `${divider.start}%`,
        [along.size]: 'var(--divider-size)',
        [across.size]: `${divider.length}%`,
      },
    };
  })
);

const pointerAlong = (divider: LayoutDivider, event: PointerEvent) =>
  divider.direction === 'row' ? event.clientX : event.clientY;

function startDrag(divider: LayoutDivider, event: PointerEvent) {
  if (drag.value || !container.value || event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget as HTMLElement;
  handle.setPointerCapture(event.pointerId);
  const { width, height } = container.value.getBoundingClientRect();
  drag.value = {
    pointerId: event.pointerId,
    handle,
    dividers: alignedDividers(getLayoutDividers(props.layout), divider),
    origin: pointerAlong(divider, event),
    container: { width, height },
  };
}

function moveDrag(event: PointerEvent) {
  const current = drag.value;
  if (!current || event.pointerId !== current.pointerId) return;
  const [divider] = current.dividers;
  const span = current.container[axisOf(divider.direction).size];
  const moved = ((pointerAlong(divider, event) - current.origin) / span) * 100;
  drag.value = {
    ...current,
    draft: moveLayoutDividers(
      props.layout,
      current.dividers,
      divider.position + moved,
      current.container
    ),
  };
}

// A canceled drag reverts, whether the browser or Escape ended it.
function endDrag(event: PointerEvent, commit: boolean) {
  const current = drag.value;
  if (event.pointerId !== current?.pointerId) return;
  if (commit && current.draft) viewStore.resizeLayout(current.draft);
  drag.value = undefined;
}

onKeyStroke('Escape', () => {
  const current = drag.value;
  if (!current) return;
  drag.value = undefined;
  releaseCapture(current);
});

watch(
  () => props.layout,
  () => {
    drag.value = undefined;
  }
);

function resetSizes(divider: LayoutDivider) {
  const layout = props.layout;
  viewStore.resizeLayout(
    resetLayoutDividers(
      layout,
      alignedDividers(getLayoutDividers(layout), divider)
    )
  );
}

function maximize(id: string) {
  if (useToolStore().currentTool !== Tools.Polygon) {
    viewStore.setActiveView(id);
    viewStore.toggleActiveViewMaximized();
  }
}
</script>

<template>
  <div ref="container" class="layout-container flex-equal">
    <LayoutGridItem
      v-for="item in items"
      :key="item.viewId"
      class="layout-item"
      :style="item.style"
      :view-id="item.viewId"
      @pointerdown.capture="viewStore.setActiveView(item.viewId)"
      @dblclick="maximize(item.viewId)"
    />
    <div
      v-for="handle in dividers"
      :key="handle.key"
      class="layout-divider"
      :class="{
        'layout-divider--vertical': handle.orientation === 'vertical',
        'layout-divider--dragging': dragged.has(handle.key),
      }"
      role="separator"
      aria-label="Resize views"
      :aria-orientation="handle.orientation"
      :style="handle.style"
      @pointerdown="startDrag(handle.divider, $event)"
      @pointermove="moveDrag"
      @pointerup="endDrag($event, true)"
      @pointercancel="endDrag($event, false)"
      @lostpointercapture="endDrag($event, false)"
      @dblclick.stop="resetSizes(handle.divider)"
    />
  </div>
</template>

<style scoped src="@/src/components/styles/utils.css"></style>
<style scoped>
.layout-container {
  --divider-size: 10px;
  position: relative;
  min-height: 0;
}
.layout-item {
  position: absolute;
  display: flex;
  min-width: 0;
  min-height: 0;
}
.layout-divider {
  position: absolute;
  z-index: 20;
  touch-action: none;
  cursor: row-resize;
}
.layout-divider--vertical {
  cursor: col-resize;
}
.layout-divider::after {
  content: '';
  position: absolute;
  inset: calc(50% - 1px) 0;
  transition: background-color 0.1s;
}
.layout-divider--vertical::after {
  inset: 0 calc(50% - 1px);
}
.layout-divider:hover::after {
  background-color: rgba(var(--v-theme-primary), 0.6);
}
.layout-divider--dragging::after,
.layout-divider--dragging:hover::after {
  background-color: rgb(var(--v-theme-primary));
}
</style>
