<script setup lang="ts">
import { DEFAULT_RECENT_TASKS_LIMIT, RECENT_TASKS_LIMITS, type User } from "@stt/shared";
import { computed, ref, useId } from "vue";
import { useI18n } from "vue-i18n";
import { NetworkError } from "../api.ts";
import { isOnline } from "../connection.ts";
import { useSessionStore } from "../stores/session.ts";
import RadioChips from "./RadioChips.vue";
import AppCheckbox from "./ui/AppCheckbox.vue";
import AppIsland from "./ui/AppIsland.vue";

const { t } = useI18n();
const session = useSessionStore();
const titleId = useId();
const limitError = ref(false);
const limitOptions = computed(() =>
  RECENT_TASKS_LIMITS.map((value) => ({
    value,
    label: value === 0 ? t("trackerSettings.hideRecentTasks") : String(value),
  })),
);

async function changeShowGaps(showGaps: boolean): Promise<void> {
  try {
    await session.changeTrackerSetting("showGaps", showGaps);
  } catch (error) {
    if (!(error instanceof NetworkError)) throw error;
  }
}

async function changeLimit(limit: User["recentTasksLimit"]): Promise<void> {
  limitError.value = false;
  try {
    await session.changeTrackerSetting("recentTasksLimit", limit);
  } catch (error) {
    limitError.value = !(error instanceof NetworkError);
  }
}
</script>

<template>
  <AppIsland as="section" :aria-labelledby="titleId">
    <h2 :id="titleId" class="text-title">{{ t("trackerSettings.title") }}</h2>
    <AppCheckbox
      :model-value="session.user?.showGaps ?? true"
      :label="t('trackerSettings.showGaps')"
      :disabled="!isOnline || session.savingTrackerSettings.showGaps"
      class="mt-4"
      @update:model-value="changeShowGaps"
    />
    <p class="mt-1.5 ml-7 text-meta text-fg-subtle">{{ t("trackerSettings.showGapsNote") }}</p>
    <RadioChips
      :model-value="session.user?.recentTasksLimit ?? DEFAULT_RECENT_TASKS_LIMIT"
      :legend="t('trackerSettings.recentTasksLimit')"
      :options="limitOptions"
      :disabled="!isOnline || session.savingTrackerSettings.recentTasksLimit"
      class="mt-5 disabled:opacity-50 max-md:[&_label]:min-h-11 disabled:[&_label]:cursor-not-allowed"
      @update:model-value="changeLimit"
    />
    <p v-if="limitError" role="alert" class="mt-2 text-meta text-danger-ink">
      {{ t("trackerSettings.saveError") }}
    </p>
  </AppIsland>
</template>
