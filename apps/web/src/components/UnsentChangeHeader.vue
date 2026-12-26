<script setup lang="ts">
import { Archive, Check, CircleAlert } from "@lucide/vue";
import { formatDate, formatShortDate } from "@stt/shared";
import { useI18n } from "vue-i18n";
import { currentLocale } from "../i18n.ts";
import type { UnsentItemView } from "../offline/projection.ts";
import ProjectMarker from "./ui/ProjectMarker.vue";

defineProps<{
  item: UnsentItemView;
  timeZone: string | null;
  reason: string;
  manual: boolean;
  clear: boolean;
}>();
const { t } = useI18n();
</script>

<template>
  <div class="flex flex-col gap-2">
    <div v-if="!manual" class="flex flex-wrap items-center justify-between gap-2">
      <span
        class="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-meta font-semibold"
        :class="
          item.record.failure?.code === 'task_archived'
            ? 'bg-surface-active text-fg-muted'
            : 'bg-danger-soft text-danger-ink'
        "
      >
        <Archive
          v-if="item.record.failure?.code === 'task_archived'"
          :size="13"
          aria-hidden="true"
        />
        <CircleAlert v-else :size="13" aria-hidden="true" class="shrink-0" />
        <span>{{ reason }}</span>
      </span>
      <time :datetime="item.startedAt" class="font-code text-meta whitespace-nowrap text-fg-subtle">
        <span class="hidden md:inline">{{
          formatDate(item.startedAt, timeZone, currentLocale())
        }}</span>
        <span class="md:hidden">{{
          formatShortDate(item.startedAt, timeZone, currentLocale())
        }}</span>
      </time>
    </div>
    <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      <h3
        class="min-w-0 text-[24px] leading-tight font-extrabold tracking-[-0.025em] wrap-anywhere md:text-[26px]"
      >
        {{ item.taskTitle }}
      </h3>
      <div v-if="item.project" class="flex min-w-0 items-center gap-1.5 text-meta text-fg-subtle">
        <ProjectMarker :color="item.project.color" :size="8" />
        <span class="min-w-0 wrap-anywhere">{{ item.project.name }}</span>
      </div>
      <div v-if="manual && item.overlap" class="ml-auto" aria-live="polite">
        <span
          v-if="clear"
          class="inline-flex items-center gap-1.5 rounded-full bg-primary-soft px-3 py-1 text-meta font-semibold text-primary-ink"
        >
          <Check :size="13" aria-hidden="true" />
          <span class="hidden md:inline">{{ t("unsent.noOverlap") }}</span>
          <span class="md:hidden">{{ t("unsent.ok") }}</span>
        </span>
        <span
          v-else-if="reason"
          class="inline-flex items-center gap-1.5 rounded-full bg-danger-soft px-3 py-1 text-meta font-semibold text-danger-ink"
        >
          <CircleAlert :size="13" aria-hidden="true" class="shrink-0" />{{ reason }}
        </span>
      </div>
    </div>
  </div>
</template>
