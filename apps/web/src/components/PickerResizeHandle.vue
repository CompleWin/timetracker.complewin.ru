<script setup lang="ts">
import { MoveVertical } from "@lucide/vue";
import { useId } from "vue";
import { useI18n } from "vue-i18n";
import AppIconButton from "./ui/AppIconButton.vue";

type Drag = { y: number; from: number };

const KEY_STEP = 40;

const IGNORED_KEYS = new Set(["Enter", " "]);

const props = defineProps<{ listHeight: number }>();
const emit = defineEmits<{
  resize: [next: number, save: boolean];
  save: [];
  reset: [];
}>();

const { t } = useI18n();
const hintId = useId();
let drag: Drag | null = null;

function startDrag(event: PointerEvent): void {
  if (event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  drag = { y: event.clientY, from: props.listHeight };
}

function moveDrag(event: PointerEvent): void {
  if (drag === null) return;
  emit("resize", drag.from + event.clientY - drag.y, false);
}

function endDrag(): void {
  if (drag === null) return;
  const from = drag.from;
  drag = null;
  if (from !== props.listHeight) emit("save");
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Home") {
    event.preventDefault();
    emit("reset");
    return;
  }
  if (IGNORED_KEYS.has(event.key)) {
    event.preventDefault();
    return;
  }
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  event.preventDefault();
  emit("resize", props.listHeight + (event.key === "ArrowDown" ? KEY_STEP : -KEY_STEP), true);
}
</script>

<template>
  <span class="ml-auto inline-flex">
    <AppIconButton
      :label="t('picker.resize')"
      size="sm"
      :aria-describedby="hintId"
      class="cursor-ns-resize! touch-none select-none"
      @pointerdown="startDrag"
      @pointermove="moveDrag"
      @pointerup="endDrag"
      @pointercancel="endDrag"
      @dblclick="emit('reset')"
      @keydown="onKeydown"
    >
      <MoveVertical :size="17" aria-hidden="true" />
    </AppIconButton>
    <span :id="hintId" class="sr-only">{{ t("picker.resizeHint") }}</span>
  </span>
</template>
