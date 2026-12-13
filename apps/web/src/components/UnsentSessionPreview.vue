<script setup lang="ts">
import { formatSessionRange, formatTime, type Session } from "@stt/shared";
import { I18nT, useI18n } from "vue-i18n";
import { currentLocale } from "../i18n.ts";

defineProps<{
  session: Pick<Session, "startedAt" | "endedAt" | "note">;
  timeZone: string | null;
}>();

const { t } = useI18n();
</script>

<template>
  <div class="flex min-w-0">
    <p class="min-w-0 font-code text-task/6 font-bold tracking-normal wrap-anywhere md:text-title">
      <I18nT
        v-if="session.endedAt === null"
        keypath="sessions.runningRange"
        tag="span"
        scope="global"
      >
        <template #start>{{ formatTime(session.startedAt, timeZone) }}</template>
        <template #running>
          <span class="text-primary">{{ t("unsent.running") }}</span>
        </template>
      </I18nT>
      <template v-else>
        {{ formatSessionRange(session.startedAt, session.endedAt, timeZone, currentLocale()) }}
      </template>
    </p>
    <p
      v-if="session.note !== ''"
      class="min-w-0 text-small wrap-anywhere whitespace-pre-wrap text-fg-muted"
      v-text="session.note"
    />
  </div>
</template>
