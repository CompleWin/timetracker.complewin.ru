<script setup lang="ts">
import { ArrowUpRight } from "@lucide/vue";
import {
  SESSION_NOTE_MAX_LENGTH,
  toDateTimeLocal,
  type MessageKey,
  type Project,
  type Session,
  type SessionFieldEditedAt,
  type Task,
} from "@stt/shared";
import {
  computed,
  nextTick,
  reactive,
  ref,
  useId,
  useTemplateRef,
  watch,
  type CSSProperties,
} from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink } from "vue-router";
import * as api from "../api.ts";
import { isOnline } from "../connection.ts";
import { hasKnownOverlap } from "../offline/projection.ts";
import { isLocalId, StorageWriteError } from "../offline/types.ts";
import { serverNowMs } from "../server-clock.ts";
import {
  editedTime,
  endsAfterStart,
  sessionChanges,
  sessionForm,
  submitErrors,
  type EditedSession,
  type SessionFormErrors,
} from "../session-form.ts";
import { useOfflineStore } from "../stores/offline.ts";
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
    linkToTask?: boolean;
    knownSessions?: Session[];
  }>(),
  {
    session: undefined,
    task: undefined,
    taskPicker: undefined,
    chosenTaskId: null,
    range: undefined,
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
const form = reactive(initialForm());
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
    form.start !== "" &&
    (form.end !== "" || isRunning) &&
    targetTaskId.value !== undefined &&
    !saving.value,
);

const endNote = computed(() =>
  isRunning && form.end === "" ? t("sessions.runningEndHint") : undefined,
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

function initialForm() {
  const filled = sessionForm(props.session, props.timeZone);
  if (props.range === undefined) return filled;
  return {
    ...filled,
    start: toDateTimeLocal(props.range.startedAt, props.timeZone),
    end: toDateTimeLocal(props.range.endedAt, props.timeZone),
  };
}

async function save(): Promise<void> {
  if (!canSave.value) return;
  const edited = editedSession();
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

function editedSession(): EditedSession {
  const original = props.session ?? props.range;
  return {
    startedAt: editedTime(form.start, original?.startedAt ?? null, props.timeZone),
    endedAt:
      form.end === "" ? null : editedTime(form.end, original?.endedAt ?? null, props.timeZone),
    note: form.note,
  };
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

function message(key: MessageKey | undefined): string | undefined {
  return key === undefined ? undefined : t(key);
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
    @close="emit('close')"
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
          <span class="min-w-0 truncate">{{ taskLabel }}</span>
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
      <AppField
        v-model="form.start"
        kind="datetime-local"
        :label="t('sessions.start')"
        :error="message(errors.startedAt)"
      />
      <AppField
        v-model="form.end"
        kind="datetime-local"
        :label="t('sessions.end')"
        :error="message(errors.endedAt)"
        :note="endNote"
      />
      <AppField
        v-model="form.note"
        kind="textarea"
        :label="t('sessions.note')"
        :placeholder="t('sessions.notePlaceholder')"
        :maxlength="SESSION_NOTE_MAX_LENGTH"
      />
      <AppFormError v-if="errors.form" placement="form">{{ t(errors.form) }}</AppFormError>
    </form>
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
