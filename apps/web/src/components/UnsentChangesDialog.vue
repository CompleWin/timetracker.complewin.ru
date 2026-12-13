<script setup lang="ts">
import { CircleAlert } from "@lucide/vue";
import {
  elapsedSec,
  formatDate,
  formatDateTime,
  formatSessionRange,
  formatTime,
  tc,
  type Session,
} from "@stt/shared";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { isOnline } from "../connection.ts";
import { currentLocale } from "../i18n.ts";
import type { UnsentItemView } from "../offline/projection.ts";
import type { EditedSession } from "../session-form.ts";
import { useOfflineStore } from "../stores/offline.ts";
import { useSessionStore } from "../stores/session.ts";
import SessionDialog from "./SessionDialog.vue";
import UnsentChangeHeader from "./UnsentChangeHeader.vue";
import UnsentSessionPreview from "./UnsentSessionPreview.vue";
import AppButton from "./ui/AppButton.vue";
import AppConfirmDialog from "./ui/AppConfirmDialog.vue";
import AppModal from "./ui/AppModal.vue";

const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const offline = useOfflineStore();
const sessionStore = useSessionStore();

const fixingItem = ref<UnsentItemView | null>(null);
const confirmingItem = ref<UnsentItemView | null>(null);
const retryingId = ref<string | null>(null);

const timeZone = computed(() => sessionStore.user?.timezone ?? null);
const locale = computed(() => currentLocale());

function overlapDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  const parts: string[] = [];
  if (minutes > 0) parts.push(tc(locale.value, "unsent.overlapMinutes", minutes));
  if (remaining > 0 || minutes === 0) {
    parts.push(tc(locale.value, "unsent.overlapSeconds", remaining));
  }
  return parts.join(" ");
}

function rejectionReason(item: UnsentItemView): string {
  const task = item.taskTitle;
  if (item.overlap === undefined) return t(item.reasonKey, { task });

  const { attempted, conflictingSession } = item.overlap;
  const startMs = Math.max(
    Date.parse(attempted.startedAt),
    Date.parse(conflictingSession.startedAt),
  );
  const endMs = Math.min(
    attempted.endedAt === null ? Infinity : Date.parse(attempted.endedAt),
    conflictingSession.endedAt === null ? Infinity : Date.parse(conflictingSession.endedAt),
  );
  const start = new Date(startMs).toISOString();
  if (endMs === Infinity) {
    return t("unsent.overlapSince", { task, start: formatTime(start, timeZone.value) });
  }
  const end = new Date(endMs).toISOString();
  return t("unsent.overlap", {
    task,
    duration: overlapDuration(elapsedSec(start, endMs)),
    range: formatSessionRange(start, end, timeZone.value, locale.value),
  });
}

function discardNote(item: UnsentItemView): string {
  const isNewSession = item.record.kind === "create" || item.record.kind === "start";
  return t(isNewSession ? "unsent.discardNewSession" : "unsent.discardSessionEdit");
}

function keptSessionNote(item: UnsentItemView): string {
  const session = item.overlap?.conflictingSession;
  if (session === undefined) return "";
  const task = item.taskTitle;
  const zone = timeZone.value;
  const language = locale.value;
  if (session.endedAt === null) {
    return t("unsent.keepRunningSession", { task, start: formatTime(session.startedAt, zone) });
  }
  const sameDay =
    formatDate(session.startedAt, zone, language) === formatDate(session.endedAt, zone, language);
  return t("unsent.keepLoggedSession", {
    task,
    start: sameDay
      ? formatTime(session.startedAt, zone)
      : formatDateTime(session.startedAt, zone, language),
    end: sameDay
      ? formatTime(session.endedAt, zone)
      : formatDateTime(session.endedAt, zone, language),
  });
}

function syntheticSession(item: UnsentItemView): Session {
  return {
    id: item.id,
    taskId: item.taskId,
    startedAt: item.startedAt,
    endedAt: item.endedAt,
    durationSec: 0,
    note: item.note,
    runId: null,
  };
}

async function saveFixed(edited: EditedSession): Promise<void> {
  const item = fixingItem.value;
  if (item === null) return;
  await offline.fixFailedRecord(item.id, edited);
  fixingItem.value = null;
}

async function retry(item: UnsentItemView): Promise<void> {
  if (!isOnline.value || retryingId.value !== null) return;
  retryingId.value = item.id;
  try {
    await offline.retryFailedRecord(item.id);
  } finally {
    retryingId.value = null;
  }
}

async function confirmDiscard(): Promise<void> {
  const item = confirmingItem.value;
  if (item === null) return;
  await offline.discardFailedRecord(item.id);
  confirmingItem.value = null;
}
</script>

<template>
  <AppConfirmDialog
    v-if="confirmingItem !== null"
    :title="t('unsent.discardQuestion')"
    :confirm-label="t('unsent.discard')"
    size="wide"
    @close="confirmingItem = null"
    @confirm="confirmDiscard"
  >
    <template #content>
      <div class="flex flex-col gap-4">
        <div class="flex flex-col gap-2 rounded-panel border border-line bg-surface-muted p-4">
          <UnsentChangeHeader :item="confirmingItem" :time-zone />
          <UnsentSessionPreview
            :session="confirmingItem"
            :time-zone
            class="flex-wrap items-center gap-x-3 gap-y-1"
          />
        </div>
        <div class="space-y-2 text-body wrap-anywhere text-fg-muted">
          <p>{{ discardNote(confirmingItem) }}</p>
          <p v-if="confirmingItem.overlap">{{ keptSessionNote(confirmingItem) }}</p>
        </div>
      </div>
    </template>
  </AppConfirmDialog>

  <SessionDialog
    v-if="fixingItem !== null"
    :time-zone
    :session="syntheticSession(fixingItem)"
    :task="{ id: fixingItem.taskId, title: fixingItem.taskTitle, project: fixingItem.project }"
    :allow-delete="false"
    :on-fix-save="saveFixed"
    @close="fixingItem = null"
    @saved="fixingItem = null"
  />

  <AppModal :title="t('unsent.title')" size="large" @close="emit('close')">
    <ul class="flex flex-col gap-3">
      <li
        v-for="item in offline.unsentItems"
        :key="item.id"
        class="flex min-w-0 flex-col gap-3 rounded-panel border border-line bg-surface-muted p-4 md:gap-4 md:p-5"
      >
        <UnsentChangeHeader :item :time-zone />
        <div
          v-if="item.overlap"
          class="grid grid-cols-[minmax(0,1fr)_1px_minmax(0,1fr)] gap-3 md:gap-6"
        >
          <div class="flex min-w-0 flex-col gap-1">
            <p class="text-caps wrap-anywhere text-fg-subtle uppercase">
              {{ t("unsent.onDevice") }}
            </p>
            <UnsentSessionPreview
              :session="{ ...item.overlap.attempted, note: item.note }"
              :time-zone
              class="flex-col gap-1"
            />
          </div>
          <div class="bg-line" aria-hidden="true" />
          <div class="flex min-w-0 flex-col gap-1">
            <p class="text-caps wrap-anywhere text-fg-subtle uppercase">{{ t("unsent.inLog") }}</p>
            <UnsentSessionPreview
              :session="item.overlap.conflictingSession"
              :time-zone
              class="flex-col gap-1"
            />
          </div>
        </div>
        <UnsentSessionPreview
          v-else
          :session="item"
          :time-zone
          class="flex-col gap-y-0.5 md:flex-row md:flex-wrap md:items-center md:gap-x-3"
        />
        <div class="flex items-start gap-2 text-small">
          <CircleAlert
            :size="16"
            :stroke-width="3.2"
            class="mt-[2.5px] shrink-0 text-danger-ink"
            aria-hidden="true"
          />
          <div class="min-w-0 space-y-0.5 wrap-anywhere text-fg-muted">
            <p class="font-semibold text-danger-ink">{{ rejectionReason(item) }}</p>
            <p v-if="item.reasonKey === 'sessions.error.overlap'">{{ t("unsent.fixOverlap") }}</p>
            <p v-else-if="item.reasonKey === 'unsent.error.taskArchived'">
              {{ t("unsent.retryArchived") }}
            </p>
          </div>
        </div>
        <div class="flex flex-col md:flex-row md:items-center md:justify-between md:gap-2">
          <div class="grid min-w-0 grid-cols-2 gap-2 md:flex md:flex-wrap">
            <AppButton variant="outline-primary" size="sm" @click="fixingItem = item">
              {{ t("unsent.fix") }}
            </AppButton>
            <AppButton
              variant="outline-gray"
              size="sm"
              :disabled="!isOnline || retryingId === item.id"
              @click="retry(item)"
            >
              {{ t("unsent.retry") }}
            </AppButton>
          </div>
          <AppButton variant="ghost-danger" size="sm" @click="confirmingItem = item">
            {{ t("unsent.discard") }}
          </AppButton>
        </div>
      </li>
    </ul>
  </AppModal>
</template>
