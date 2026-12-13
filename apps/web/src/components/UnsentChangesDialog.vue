<script setup lang="ts">
import { formatDate, formatSessionRange, formatTime, type Session } from "@stt/shared";
import { computed, ref } from "vue";
import { I18nT, useI18n } from "vue-i18n";
import { isOnline } from "../connection.ts";
import { currentLocale } from "../i18n.ts";
import type { UnsentItemView } from "../offline/projection.ts";
import type { EditedSession } from "../session-form.ts";
import { useOfflineStore } from "../stores/offline.ts";
import { useSessionStore } from "../stores/session.ts";
import SessionDialog from "./SessionDialog.vue";
import AppButton from "./ui/AppButton.vue";
import AppConfirmDialog from "./ui/AppConfirmDialog.vue";
import AppModal from "./ui/AppModal.vue";
import ProjectMarker from "./ui/ProjectMarker.vue";

const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const offline = useOfflineStore();
const sessionStore = useSessionStore();

const fixingItem = ref<UnsentItemView | null>(null);
const confirmingItem = ref<UnsentItemView | null>(null);
const retryingId = ref<string | null>(null);

const timeZone = computed(() => sessionStore.user?.timezone ?? null);
const locale = computed(() => currentLocale());

function itemDate(item: UnsentItemView): string {
  return formatDate(item.startedAt, timeZone.value, locale.value);
}

function itemStart(item: UnsentItemView): string {
  return formatTime(item.startedAt, timeZone.value);
}

function itemRange(item: UnsentItemView): string {
  if (item.endedAt === null) return "";
  return formatSessionRange(item.startedAt, item.endedAt, timeZone.value, locale.value);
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
    @close="confirmingItem = null"
    @confirm="confirmDiscard"
  >
    {{ t("unsent.discardNote") }}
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

  <AppModal :title="t('unsent.title')" wide @close="emit('close')">
    <ul class="flex flex-col gap-3">
      <li
        v-for="item in offline.unsentItems"
        :key="item.id"
        class="flex flex-col gap-2 rounded-panel border border-line bg-surface-muted p-4"
      >
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <ProjectMarker v-if="item.project" :color="item.project.color" :size="8" />
          <span class="text-body font-semibold break-words text-fg">{{ item.taskTitle }}</span>
          <span aria-hidden="true" class="text-meta text-fg-faint">{{ t("meta.separator") }}</span>
          <span class="font-code text-meta text-fg-subtle">{{ itemDate(item) }}</span>
          <I18nT
            v-if="item.endedAt === null"
            keypath="sessions.runningRange"
            tag="span"
            scope="global"
            class="font-code text-meta whitespace-nowrap"
          >
            <template #start>{{ itemStart(item) }}</template>
            <template #running>
              <span class="text-primary">{{ t("sessions.running") }}</span>
            </template>
          </I18nT>
          <span v-else class="font-code text-meta whitespace-nowrap text-fg">
            {{ itemRange(item) }}
          </span>
        </div>
        <p
          v-if="item.note !== ''"
          class="text-small break-words whitespace-pre-wrap text-fg-muted"
          v-text="item.note"
        />
        <p class="text-small text-danger-ink">{{ t(item.reasonKey) }}</p>
        <div class="flex flex-wrap items-center gap-2 pt-1">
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
          <AppButton variant="ghost-danger" size="sm" @click="confirmingItem = item">
            {{ t("unsent.discard") }}
          </AppButton>
        </div>
      </li>
    </ul>
  </AppModal>
</template>
