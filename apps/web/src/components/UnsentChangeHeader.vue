<script setup lang="ts">
import { formatDate } from "@stt/shared";
import { currentLocale } from "../i18n.ts";
import type { UnsentItemView } from "../offline/projection.ts";
import ProjectMarker from "./ui/ProjectMarker.vue";

defineProps<{
  item: UnsentItemView;
  timeZone: string | null;
}>();
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
    <div class="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 md:gap-x-3">
      <p class="min-w-0 text-title wrap-anywhere">{{ item.taskTitle }}</p>
      <div v-if="item.project" class="flex min-w-0 items-center gap-1.5 text-meta text-fg-subtle">
        <ProjectMarker :color="item.project.color" :size="8" />
        <span class="min-w-0 wrap-anywhere">{{ item.project.name }}</span>
      </div>
    </div>
    <time :datetime="item.startedAt" class="font-code text-meta whitespace-nowrap text-fg-subtle">
      {{ formatDate(item.startedAt, timeZone, currentLocale()) }}
    </time>
  </div>
</template>
