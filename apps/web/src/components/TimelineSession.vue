<script setup lang="ts">
import {
  elapsedSec,
  formatClock,
  formatDuration,
  formatTime,
  type Project,
  type SessionWithTask,
} from "@stt/shared";
import { computed, ref, useTemplateRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { currentLocale } from "../i18n.ts";
import { sessionRange } from "../session-range.ts";
import AppPulseDot from "./ui/AppPulseDot.vue";
import ProjectMarker from "./ui/ProjectMarker.vue";

const RANGE_MIN_HEIGHT_PX = 44;

const props = defineProps<{
  session: SessionWithTask;
  project: Project | null;
  heightPx: number;
  now: number;
  timeZone: string | null;
}>();
const emit = defineEmits<{ edit: [] }>();

const { t } = useI18n();

const isRunning = computed(() => props.session.endedAt === null);
const noteSpace = useTemplateRef("noteSpace");
const noteLines = ref(0);

watch(noteSpace, (element, _, onCleanup) => {
  if (!element) return;
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
    noteLines.value = Math.floor(entry.contentRect.height / lineHeight);
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});

const range = computed(() => {
  const { session, timeZone } = props;
  if (session.endedAt === null) return sessionRange(session, timeZone, currentLocale());
  return `${formatTime(session.startedAt, timeZone)}–${formatTime(session.endedAt, timeZone)}`;
});

const label = computed(() =>
  t("timeline.editSession", { title: props.session.task.title, range: range.value }),
);

const duration = computed(() =>
  isRunning.value
    ? formatClock(elapsedSec(props.session.startedAt, props.now))
    : formatDuration(props.session.durationSec, currentLocale()),
);
</script>

<template>
  <button
    type="button"
    :aria-label="label"
    :title="label"
    class="flex cursor-pointer flex-col overflow-hidden rounded-field border-2 px-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    :class="[
      isRunning
        ? 'z-10 border-primary bg-surface-island'
        : 'border-transparent bg-surface-page hover:bg-surface-active',
      heightPx < RANGE_MIN_HEIGHT_PX ? 'justify-center' : 'justify-start pt-1',
    ]"
    @click="emit('edit')"
  >
    <span class="flex min-w-0 items-center gap-1.5">
      <AppPulseDot v-if="isRunning" :size="8" />
      <ProjectMarker v-else-if="project" :color="project.color" :size="8" />
      <span class="min-w-0 flex-1 truncate text-meta font-semibold text-fg">
        {{ session.task.title }}
      </span>
      <span
        class="flex-none font-code text-meta tabular-nums"
        :class="isRunning ? 'text-primary' : 'text-fg-muted'"
      >
        {{ duration }}
      </span>
    </span>
    <span
      v-if="heightPx >= RANGE_MIN_HEIGHT_PX"
      class="font-code text-caps tracking-normal text-fg-subtle"
    >
      {{ range }}
    </span>
    <span
      v-if="heightPx >= RANGE_MIN_HEIGHT_PX && session.note !== ''"
      ref="noteSpace"
      class="flex-1 overflow-hidden text-meta text-fg-muted"
    >
      <span
        v-if="noteLines > 0"
        class="line-clamp-(--note-lines) wrap-anywhere whitespace-pre-wrap"
        :style="{ '--note-lines': noteLines }"
      >
        {{ session.note }}
      </span>
    </span>
  </button>
</template>
