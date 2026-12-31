<script setup lang="ts">
import { ArrowRight, ArrowUpRight, Calendar, ChevronDown } from "@lucide/vue";
import {
  SESSION_NOTE_MAX_LENGTH,
  formatDate,
  formatTime,
  type Project,
  type Session,
  type SessionFieldEditedAt,
  type Task,
} from "@stt/shared";
import { computed, nextTick, ref, useId, useTemplateRef, watch, type CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink } from "vue-router";
import * as api from "../api.ts";
import { isOnline } from "../connection.ts";
import { hasKnownOverlap } from "../offline/projection.ts";
import { isLocalId, StorageWriteError } from "../offline/types.ts";
import { serverNowMs } from "../server-clock.ts";
import {
  periodDuration,
  type SessionPeriod,
  endsAfterStart,
  sessionChanges,
  submitErrors,
  type EditedSession,
  type SessionFormErrors,
} from "../session-form.ts";
import { useOfflineStore } from "../stores/offline.ts";
import { currentLocale } from "../i18n.ts";
import SessionPeriodPanel, { type Boundary } from "./SessionPeriodPanel.vue";
import TaskPicker from "./TaskPicker.vue";
import AppButton from "./ui/AppButton.vue";
import AppConfirmDialog from "./ui/AppConfirmDialog.vue";
import AppField from "./ui/AppField.vue";
import AppFormError from "./ui/AppFormError.vue";
import AppModal from "./ui/AppModal.vue";
import AppSectionLabel from "./ui/AppSectionLabel.vue";
import ProjectMarker from "./ui/ProjectMarker.vue";

export type SessionTask = { id: string; title: string; project: Project | null };

type TaskPickerData = { tasks: Task[]; projects: Project[]; todaySec: Map<string, number> };

export type SessionRange = { startedAt: string; endedAt: string };

const PICKER_BOTTOM_MARGIN_PX = 8;
const MAX_PICKER_WIDTH_PX = 640;
const PICKER_SIDE_MARGIN_PX = 16;

const props = withDefaults(
  defineProps<{
    timeZone: string | null;
    session?: Session;
    task?: SessionTask;
    taskPicker?: TaskPickerData;
    chosenTaskId?: string | null;
    range?: SessionRange;
    initialDay?: string;
    linkToTask?: boolean;
    knownSessions?: Session[];
  }>(),
  {
    session: undefined,
    task: undefined,
    taskPicker: undefined,
    chosenTaskId: null,
    range: undefined,
    initialDay: undefined,
    linkToTask: false,
    knownSessions: () => [],
  },
);
const emit = defineEmits<{ close: []; saved: [] }>();

const { t } = useI18n();
const offline = useOfflineStore();
const formId = useId();
const taskFieldId = useId();
const pickerId = useId();
const initialDay = props.initialDay ?? new Date(serverNowMs()).toISOString();
const original = props.session ?? props.range;
const period = ref<SessionPeriod>({
  startedAt: original?.startedAt ?? null,
  endedAt: original?.endedAt ?? null,
});
const note = ref(props.session?.note ?? "");
const periodButton = useTemplateRef("periodButton");
const periodId = useId();
const boundary = ref<Boundary | null>(null);
const duration = computed(() => periodDuration(period.value));
const chosenTaskId = ref(props.chosenTaskId);
const pickerOpen = ref(false);
const pickerStyle = ref<CSSProperties>({});
const pickerField = useTemplateRef("pickerField");
const taskButton = useTemplateRef("taskButton");
const errors = ref<SessionFormErrors>({});
const saving = ref(false);
const confirmingDelete = ref(false);

const isRunning = props.session?.endedAt === null;

const chosenTask = computed(() =>
  props.taskPicker?.tasks.find((task) => task.id === chosenTaskId.value),
);
const targetTaskId = computed(
  () => props.task?.id ?? chosenTask.value?.id ?? props.session?.taskId,
);
const taskLabel = computed(() => {
  const task = chosenTask.value;
  if (task === undefined) return t("sessions.chooseTask");
  const project = props.taskPicker?.projects.find((project) => project.id === task.projectId);
  return project === undefined
    ? task.title
    : t("sessions.taskOption", { title: task.title, project: project.name });
});

const canSave = computed(
  () =>
    period.value.startedAt !== null &&
    (period.value.endedAt !== null || isRunning) &&
    targetTaskId.value !== undefined &&
    !saving.value,
);

const endNote = computed(() =>
  isRunning && period.value.endedAt === null ? t("sessions.runningEndHint") : undefined,
);

watch(pickerOpen, (open, _, onCleanup) => {
  const dialog = taskButton.value?.closest("dialog");
  if (!open || !dialog) return;
  const viewport = window.visualViewport;
  const observer = new ResizeObserver(placePicker);
  observer.observe(dialog);
  dialog.addEventListener("scroll", placePicker);
  window.addEventListener("resize", placePicker);
  viewport?.addEventListener("resize", placePicker);
  viewport?.addEventListener("scroll", placePicker);
  onCleanup(() => {
    observer.disconnect();
    dialog.removeEventListener("scroll", placePicker);
    window.removeEventListener("resize", placePicker);
    viewport?.removeEventListener("resize", placePicker);
    viewport?.removeEventListener("scroll", placePicker);
  });
});

function placePicker(): void {
  const field = taskButton.value?.getBoundingClientRect();
  if (!field) return;
  const viewport = window.visualViewport;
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
  pickerStyle.value = {
    left: `${left}px`,
    top: `${field.top}px`,
    width: `${width}px`,
    maxHeight: `${Math.max(0, viewportBottom - field.top - PICKER_BOTTOM_MARGIN_PX)}px`,
  };
}

function openPicker(): void {
  placePicker();
  pickerOpen.value = true;
}

async function closePicker(): Promise<void> {
  pickerOpen.value = false;
  await nextTick();
  taskButton.value?.focus();
}

function selectTask(task: Task): Promise<void> {
  chosenTaskId.value = task.id;
  return closePicker();
}

function closePickerOnEscape(event: KeyboardEvent): void {
  if (!pickerOpen.value || event.key !== "Escape" || event.defaultPrevented) return;
  event.preventDefault();
  void closePicker();
}

function closePickerOutside(target: EventTarget | null): void {
  if (pickerOpen.value && target instanceof Node && !pickerField.value?.contains(target)) {
    pickerOpen.value = false;
  }
}

function onTaskLabelClick(event: MouseEvent): void {
  if (!pickerOpen.value) return;
  event.preventDefault();
  void closePicker();
}

function openPeriod(event: MouseEvent): void {
  const field = periodButton.value?.getBoundingClientRect();
  boundary.value =
    event.detail && field && event.clientX > field.left + field.width / 2 ? "end" : "start";
}

async function closePeriod(value?: SessionPeriod): Promise<void> {
  if (value) {
    period.value = value;
    errors.value = {};
  }
  boundary.value = null;
  await nextTick();
  periodButton.value?.focus();
}

function closeDialog(): void {
  if (boundary.value) void closePeriod();
  else emit("close");
}

async function save(): Promise<void> {
  const { startedAt, endedAt } = period.value;
  if (!canSave.value || !startedAt) return;
  const edited = { startedAt, endedAt, note: note.value };
  if (!endsAfterStart(edited)) {
    errors.value = { endedAt: "sessions.error.endNotAfterStart" };
    return;
  }
  errors.value = {};
  saving.value = true;
  try {
    const localErrors = validateOffline(edited);
    if (localErrors !== null) {
      errors.value = localErrors;
      return;
    }
    await submit(edited);
    emit("saved");
  } catch (error) {
    if (error instanceof StorageWriteError) {
      errors.value = { form: "offline.storageError" };
    } else {
      errors.value = submitErrors(error);
    }
  } finally {
    saving.value = false;
  }
}

function shouldQueueWrite(): boolean {
  if (!isOnline.value) return true;
  const sessionId = props.session?.id;
  if (sessionId !== undefined && isLocalId(sessionId)) return true;
  return offline.hasPendingSessionChange(targetTaskId.value, sessionId);
}

function validateOffline(edited: EditedSession): SessionFormErrors | null {
  if (!shouldQueueWrite()) return null;
  const nowMs = serverNowMs();
  if (Date.parse(edited.startedAt) > nowMs) {
    return { startedAt: "sessions.error.future" };
  }
  if (edited.endedAt !== null && Date.parse(edited.endedAt) > nowMs) {
    return { endedAt: "sessions.error.future" };
  }
  const taskId = targetTaskId.value;
  if (
    taskId !== undefined &&
    hasKnownOverlap(
      props.knownSessions,
      taskId,
      edited.startedAt,
      edited.endedAt,
      props.session?.id,
    )
  ) {
    return { form: "sessions.error.overlap" };
  }
  return null;
}

function targetTaskInfo(): { id: string; title: string; projectId: string | null } | undefined {
  if (props.task !== undefined) {
    return {
      id: props.task.id,
      title: props.task.title,
      projectId: props.task.project?.id ?? null,
    };
  }
  if (chosenTask.value !== undefined) {
    return {
      id: chosenTask.value.id,
      title: chosenTask.value.title,
      projectId: chosenTask.value.projectId,
    };
  }
  return undefined;
}

async function submit({ endedAt, ...edited }: EditedSession): Promise<void> {
  if (props.session !== undefined) return saveChanges(props.session, { ...edited, endedAt });
  const task = targetTaskInfo();
  if (endedAt === null || task === undefined) return;
  const payload = { ...edited, endedAt };
  const idempotencyKey = crypto.randomUUID();
  if (shouldQueueWrite()) {
    await offline.enqueueCreate(task, payload, idempotencyKey);
    return;
  }
  try {
    const change = await api.createSession(task.id, payload, { idempotencyKey });
    await offline.confirmDirectChange({
      record: {
        kind: "create",
        taskTitle: task.title,
        projectId: task.projectId,
        idempotencyKey,
      },
      change,
    });
  } catch (error) {
    await offline.enqueueCreate(task, payload, idempotencyKey, api.retryAt(error));
  }
}

async function saveChanges(session: Session, edited: EditedSession): Promise<void> {
  const changes = sessionChanges(session, edited);
  if (Object.keys(changes).length === 0) return;
  const nowIso = new Date(serverNowMs()).toISOString();
  const fieldEditedAt: SessionFieldEditedAt = {
    ...(changes.startedAt !== undefined && { startedAt: nowIso }),
    ...(changes.endedAt !== undefined && { endedAt: nowIso }),
    ...(changes.note !== undefined && { note: nowIso }),
  };
  const task = targetTaskInfo() ?? { id: session.taskId, title: "", projectId: null };
  const idempotencyKey = crypto.randomUUID();
  if (shouldQueueWrite()) {
    await offline.enqueueEdit(session, task, changes, fieldEditedAt, idempotencyKey);
    if (changes.note !== undefined) offline.setLiveNote(session.id, null);
    return;
  }
  try {
    const change = await api.updateSession(
      session.id,
      { ...changes, fieldEditedAt },
      { idempotencyKey },
    );
    if (changes.note !== undefined) offline.setLiveNote(session.id, null);
    await offline.confirmDirectChange({
      record: {
        kind: "edit",
        sessionId: session.id,
        taskTitle: task.title,
        projectId: task.projectId,
        idempotencyKey,
      },
      change,
    });
  } catch (error) {
    await offline.enqueueEdit(
      session,
      task,
      changes,
      fieldEditedAt,
      idempotencyKey,
      api.retryAt(error),
    );
    if (changes.note !== undefined) offline.setLiveNote(session.id, null);
  }
}

async function remove(): Promise<void> {
  if (props.session === undefined) return;
  await api.deleteSession(props.session.id);
  emit("saved");
}
</script>

<template>
  <AppConfirmDialog
    v-if="confirmingDelete"
    :title="t('sessions.deleteQuestion')"
    :confirm-label="t('sessions.delete')"
    @close="confirmingDelete = false"
    @confirm="remove"
  />
  <AppModal
    :title="t(session ? 'sessions.edit' : 'sessions.new')"
    @close="closeDialog"
    @click="closePickerOutside($event.target)"
    @keydown="closePickerOnEscape"
  >
    <form :id="formId" class="flex flex-col gap-5" @submit.prevent="save">
      <div
        v-if="taskPicker !== undefined"
        ref="pickerField"
        class="min-w-0"
        @focusout="closePickerOutside($event.relatedTarget)"
      >
        <AppSectionLabel as="label" :for="taskFieldId" class="mb-2" @click="onTaskLabelClick">
          {{ t("sessions.task") }}
        </AppSectionLabel>
        <button
          :id="taskFieldId"
          ref="taskButton"
          type="button"
          autofocus
          :disabled="pickerOpen"
          :aria-label="t('sessions.taskField', { task: taskLabel })"
          :aria-expanded="pickerOpen"
          :aria-controls="pickerOpen ? pickerId : undefined"
          class="flex h-[46px] w-full cursor-pointer items-center rounded-field border border-line-strong px-4 text-left text-input transition-colors duration-150 focus:border-primary focus:outline-hidden"
          :class="[
            chosenTask === undefined ? 'text-fg-subtle' : 'text-fg',
            { invisible: pickerOpen },
          ]"
          @click="openPicker"
        >
          <span class="min-w-0 flex-1 truncate">{{ taskLabel }}</span>
          <ChevronDown :size="16" class="text-fg-subtle" aria-hidden="true" />
        </button>
        <TaskPicker
          v-if="pickerOpen"
          :id="pickerId"
          :tasks="taskPicker.tasks"
          :projects="taskPicker.projects"
          :today-sec="taskPicker.todaySec"
          selection-only
          class="fixed z-10 flex flex-col"
          :style="pickerStyle"
          @select="selectTask"
          @close="closePicker"
        />
      </div>
      <div v-else-if="session && task" class="flex min-h-9 items-center gap-2">
        <ProjectMarker v-if="task.project" :color="task.project.color" />
        <span class="min-w-0 flex-1 text-body font-semibold break-words">{{ task.title }}</span>
        <RouterLink
          v-if="linkToTask"
          :to="`/tasks/${task.id}`"
          class="inline-flex min-h-9 flex-none items-center gap-1.5 rounded-full px-3 text-small text-fg-muted no-underline transition-colors duration-150 hover:bg-surface-page hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        >
          {{ t("sessions.toTask") }}
          <ArrowUpRight :size="15" aria-hidden="true" />
        </RouterLink>
      </div>
      <div>
        <div class="mb-2 flex min-h-[26px] items-center justify-between">
          <AppSectionLabel :id="periodId" as="label" :for="periodId + '-field'">{{
            t("sessions.period")
          }}</AppSectionLabel>
          <span
            v-if="duration"
            class="rounded-full bg-primary-soft px-2.5 py-1 text-meta font-semibold text-primary-ink"
            >{{ duration }}</span
          >
        </div>
        <button
          :id="periodId + '-field'"
          ref="periodButton"
          :aria-labelledby="periodId + ' ' + periodId + '-field'"
          type="button"
          :autofocus="!taskPicker"
          :aria-expanded="!!boundary"
          class="flex min-h-[78px] w-full cursor-pointer items-center justify-between rounded-field border px-3 text-fg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          :class="boundary ? 'border-primary ring-1 ring-inset ring-primary' : 'border-line-strong'"
          @click="openPeriod"
        >
          <Calendar :size="18" aria-hidden="true" />
          <template v-for="(iso, index) in [period.startedAt, period.endedAt]" :key="index">
            <ArrowRight v-if="index" :size="16" aria-hidden="true" />
            <span class="flex min-w-0 flex-1 flex-col items-center font-code">
              <span class="sr-only">{{ t(index ? "sessions.end" : "sessions.start") }}</span>
              <span class="text-title font-bold" :class="iso ? 'text-fg' : 'text-fg-faint'">{{
                iso ? formatTime(iso, timeZone) : t("sessions.timePlaceholder")
              }}</span>
              <span class="text-small text-fg-muted">{{
                !iso && isRunning && index
                  ? t("sessions.running")
                  : formatDate(iso ?? initialDay, timeZone, currentLocale())
              }}</span>
            </span>
          </template>
          <ChevronDown :size="16" aria-hidden="true" />
        </button>
        <AppFormError v-if="errors.startedAt || errors.endedAt">{{
          t(errors.startedAt ?? errors.endedAt!)
        }}</AppFormError>
        <p v-if="endNote" class="mt-2 text-meta text-fg-subtle">{{ endNote }}</p>
      </div>
      <AppField
        v-model="note"
        kind="textarea"
        :label="t('sessions.note')"
        :placeholder="t('sessions.notePlaceholder')"
        :maxlength="SESSION_NOTE_MAX_LENGTH"
      />
      <AppFormError v-if="errors.form" placement="form">{{ t(errors.form) }}</AppFormError>
    </form>
    <template v-if="boundary" #panel>
      <SessionPeriodPanel
        :period
        :initial-day
        :initial-boundary="boundary"
        :running="isRunning"
        :time-zone
        @close="closePeriod()"
        @apply="closePeriod"
      />
    </template>
    <template #actions>
      <AppButton
        v-if="session && !isLocalId(session.id)"
        variant="ghost-danger"
        class="md:mr-auto"
        :disabled="!isOnline"
        @click="confirmingDelete = true"
      >
        {{ t("sessions.delete") }}
      </AppButton>
      <AppButton type="submit" :form="formId" width="full-on-mobile" :disabled="!canSave">
        {{ t("form.save") }}
      </AppButton>
    </template>
  </AppModal>
</template>
