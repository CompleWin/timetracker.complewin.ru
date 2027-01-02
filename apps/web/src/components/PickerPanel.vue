<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useTemplateRef, watch, type CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import { DESKTOP_QUERY } from "../picker-resize.ts";

const PICKER_BOTTOM_MARGIN_PX = 8;
const MAX_PICKER_WIDTH_PX = 640;
const PICKER_SIDE_MARGIN_PX = 16;

const props = defineProps<{ sessionField?: HTMLElement | null }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const desktop = window.matchMedia(DESKTOP_QUERY);
const viewport = window.visualViewport;
const mobile = ref(!desktop.matches);
const dialog = useTemplateRef("dialog");
const position = ref(panelPosition());

const form = props.sessionField?.closest("dialog");
const observer = form ? new ResizeObserver(placePanel) : null;

onMounted(() => {
  if (form) {
    observer?.observe(form);
    form.addEventListener("scroll", placePanel);
  }
  window.addEventListener("resize", placePanel);
  viewport?.addEventListener("resize", placePanel);
  viewport?.addEventListener("scroll", placePanel);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  form?.removeEventListener("scroll", placePanel);
  window.removeEventListener("resize", placePanel);
  viewport?.removeEventListener("resize", placePanel);
  viewport?.removeEventListener("scroll", placePanel);
});

watch(
  dialog,
  (element, _, onCleanup) => {
    if (!element) return;
    element.showModal();
    onCleanup(() => element.close());
  },
  { flush: "post" },
);

function placePanel(): void {
  mobile.value = !desktop.matches;
  position.value = panelPosition();
}

function panelPosition(): CSSProperties | undefined {
  if (mobile.value) {
    return {
      left: `${viewport?.offsetLeft ?? 0}px`,
      top: `${viewport?.offsetTop ?? 0}px`,
      width: `${viewport?.width ?? window.innerWidth}px`,
      height: `${viewport?.height ?? window.innerHeight}px`,
    };
  }
  const field = props.sessionField?.getBoundingClientRect();
  if (!field) return;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const viewportWidth = viewport?.width ?? document.documentElement.clientWidth;
  const width = Math.max(
    0,
    Math.min(MAX_PICKER_WIDTH_PX, viewportWidth - 2 * PICKER_SIDE_MARGIN_PX),
  );
  const leftLimit = viewportLeft + PICKER_SIDE_MARGIN_PX;
  const rightLimit = viewportLeft + viewportWidth - PICKER_SIDE_MARGIN_PX;
  const centeredLeft = field.left + (field.width - width) / 2;
  const left = Math.max(leftLimit, Math.min(centeredLeft, rightLimit - width));
  const viewportBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight);
  return {
    left: `${left}px`,
    top: `${field.top}px`,
    width: `${width}px`,
    maxHeight: `${Math.max(0, viewportBottom - field.top - PICKER_BOTTOM_MARGIN_PX)}px`,
  };
}
</script>

<template>
  <dialog
    v-if="mobile"
    ref="dialog"
    :aria-label="t('picker.region')"
    class="fixed inset-auto m-0 max-h-none max-w-none overflow-hidden overscroll-contain bg-surface-island text-fg backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-surface-island"
    :style="position"
    @cancel.stop.prevent="emit('close')"
  >
    <div
      role="region"
      :aria-label="t('picker.region')"
      class="flex h-full flex-col overflow-hidden"
    >
      <slot :mobile="true" />
    </div>
  </dialog>
  <div
    v-else
    role="region"
    :aria-label="t('picker.region')"
    class="overflow-hidden rounded-island border border-line bg-surface-island shadow-popover"
    :class="{ 'fixed z-10 flex flex-col': sessionField }"
    :style="position"
  >
    <slot :mobile="false" />
  </div>
</template>
