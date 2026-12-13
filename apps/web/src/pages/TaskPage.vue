<script setup lang="ts">
import { ChevronLeft } from "@lucide/vue";
import {
  lastDays,
  type NotionBlockPosition,
  type Project,
  type Session,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRouter } from "vue-router";
import * as api from "../api.ts";
import { useAutoRefresh } from "../auto-refresh.ts";
import SessionDialog from "../components/SessionDialog.vue";
import TaskDays from "../components/TaskDays.vue";
import TaskDeleteDialog from "../components/TaskDeleteDialog.vue";
import TaskDialog from "../components/TaskDialog.vue";
import TaskNotion from "../components/TaskNotion.vue";
import TaskOverview from "../components/TaskOverview.vue";
import TaskSessions from "../components/TaskSessions.vue";
import AppButton from "../components/ui/AppButton.vue";
import AppFormError from "../components/ui/AppFormError.vue";
import AppIsland from "../components/ui/AppIsland.vue";
import AppSkeleton from "../components/ui/AppSkeleton.vue";
import { isOnline } from "../connection.ts";
import { startedIn } from "../day-sessions.ts";
import {
  projectActiveSessions,
  projectPeriodSessions,
  projectTask,
  projectTaskSessions,
} from "../offline/projection.ts";
import { isLocalId, StorageWriteError } from "../offline/types.ts";
import { serverNowMs, useServerNow } from "../server-clock.ts";
import { useOfflineStore } from "../stores/offline.ts";
import { useSessionStore } from "../stores/session.ts";
import { changeTimer } from "../timers.ts";

type OpenDialog =
  | { kind: "session"; session?: Session }
  | { kind: "task"; projects: Project[] }
  | { kind: "deleteTask"; task: Task };

type TaskPageData = {
  task: Task;
  project: Project | null;
  sessions: Session[];
  periodSessions: SessionWithTask[];
};

const NOT_FOUND_STATUS = 404;
const PERIOD_DAYS = 14;
const MS_PER_MINUTE = 60_000;

const props = defineProps<{ id: string }>();

const { t } = useI18n();
const router = useRouter();
const account = useSessionStore();
const offline = useOfflineStore();
const serverData = ref<TaskPageData | null>(null);
const dialog = ref<OpenDialog | null>(null);
const now = useServerNow();
let latestLoad = 0;

const timeZone = computed(() => account.user?.timezone ?? null);
const currentMinute = computed(() => Math.floor(now.value / MS_PER_MINUTE));
const days = computed(() => periodOf(currentMinute.value * MS_PER_MINUTE));

const project = computed(() => serverData.value?.project ?? null);
const sessions = computed(() =>
  serverData.value === null
    ? []
    : projectTaskSessions(serverData.value.sessions, offline.records, props.id, now.value),
);
const task = computed(() =>
  serverData.value === null
    ? null
    : projectTask(serverData.value.task, serverData.value.sessions, offline.records, now.value),
);
const periodSessions = computed(() => {
  if (serverData.value === null) return [];
  const period = days.value;
  const fromMs = Date.parse(period[0]?.from ?? new Date(now.value).toISOString());
  const toMs = Date.parse(period[period.length - 1]?.to ?? new Date(now.value).toISOString());
  const tasksMap = new Map([[serverData.value.task.id, serverData.value.task]]);
  return projectPeriodSessions(
    serverData.value.periodSessions,
    offline.records,
    tasksMap,
    fromMs,
    toMs,
    now.value,
    props.id,
  );
});

const taskArchived = computed(() => task.value?.archived === true);
const projectArchived = computed(() => project.value?.archived === true);
const isActive = computed(() => !taskArchived.value && !projectArchived.value);

const running = computed(() =>
  sessions.value.find((session) => session.id === task.value?.runningSessionId),
);
const todaySessions = computed(() => {
  const today = days.value.at(-1);
  return today === undefined ? [] : startedIn(today, periodSessions.value);
});

const sessionTask = computed(() =>
  task.value === null
    ? undefined
    : { id: task.value.id, title: task.value.title, project: project.value },
);

watch(
  () => props.id,
  () => {
    hydrateFromSnapshot();
    void load();
  },
  { immediate: true },
);
watch(timeZone, load);
watch(
  () => offline.syncVersion,
  () => {
    if (isOnline.value && account.user !== null) void load();
  },
);
useAutoRefresh(load);

function hydrateFromSnapshot(): void {
  const detail = offline.snapshot?.taskDetails[props.id];
  if (detail !== undefined) {
    serverData.value = {
      task: detail.task,
      project: detail.project,
      sessions: detail.sessions,
      periodSessions: detail.periodSessions,
    };
  }
}

function periodOf(epochMs: number) {
  return lastDays(new Date(epochMs).toISOString(), timeZone.value, PERIOD_DAYS);
}

async function load(): Promise<void> {
  const loadNumber = ++latestLoad;
  try {
    const loaded = await fetchPageData(props.id);
    if (loadNumber !== latestLoad) return;
    serverData.value = loaded;
    if (account.user !== null) {
      offline.saveTaskDetail(
        account.user,
        loaded.task,
        loaded.project,
        loaded.sessions,
        loaded.periodSessions,
      );
    }
  } catch (error) {
    if (error instanceof api.NetworkError) return;
    if (error instanceof api.HttpError && error.status === 401) {
      offline.pauseForUnauthorized();
      return;
    }
    if (!(error instanceof api.HttpError && error.status === NOT_FOUND_STATUS)) throw error;
    await router.replace("/");
  }
}

async function fetchPageData(id: string): Promise<TaskPageData> {
  const period = periodOf(serverNowMs());
  const from = period[0]?.from ?? "";
  const to = period[period.length - 1]?.to ?? "";
  const [loadedTask, loadedSessions, loadedPeriodSessions] = await Promise.all([
    api.fetchTask(id),
    api.fetchTaskSessions(id),
    api.fetchPeriodSessions(from, to, id),
  ]);
  const loadedProject =
    loadedTask.projectId === null ? null : await api.fetchProject(loadedTask.projectId);
  return {
    task: loadedTask,
    project: loadedProject,
    sessions: loadedSessions,
    periodSessions: loadedPeriodSessions,
  };
}

async function changeAndReload(change: () => Promise<unknown>): Promise<void> {
  await change();
  if (isOnline.value) await load();
}

function activeTimersCount(): number {
  const serverActive = offline.snapshot?.activeSessions ?? [];
  return projectActiveSessions(serverActive, offline.records, offline.tasksById, now.value).length;
}

async function startTimer(): Promise<void> {
  const currentTask = task.value;
  if (currentTask === null) return;
  const startedAt = new Date(serverNowMs()).toISOString();
  if (!isOnline.value) {
    await runStorageAction(() => offline.enqueueStart(currentTask, startedAt, activeTimersCount()));
    return;
  }
  const idempotencyKey = crypto.randomUUID();
  try {
    await changeTimer(() => api.startTimer(props.id, undefined, { idempotencyKey }));
    await load();
  } catch (error) {
    if (!(error instanceof api.NetworkError)) throw error;
    await runStorageAction(() =>
      offline.enqueueStart(currentTask, startedAt, activeTimersCount(), idempotencyKey),
    );
  }
}

async function stopTimer(): Promise<void> {
  const currentTask = task.value;
  const currentRunning = running.value;
  if (currentTask === null || currentRunning === undefined) return;
  const stoppedAt = new Date(serverNowMs()).toISOString();
  if (!isOnline.value || isLocalId(currentRunning.id)) {
    await runStorageAction(() => offline.enqueueStop(currentRunning, currentTask, stoppedAt));
    return;
  }
  try {
    await changeTimer(() => api.stopTimer(props.id));
    await load();
  } catch (error) {
    if (!(error instanceof api.NetworkError)) throw error;
    await runStorageAction(() => offline.enqueueStop(currentRunning, currentTask, stoppedAt));
  }
}

async function runStorageAction(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof StorageWriteError) {
      offline.reportStorageError();
      return;
    }
    throw error;
  }
}

function setArchived(archived: boolean): Promise<void> {
  return changeAndReload(() => api.updateTask(props.id, { archived }));
}

function setBlockPosition(notionBlockPosition: NotionBlockPosition | null): Promise<void> {
  return changeAndReload(() => api.updateTask(props.id, { notionBlockPosition }));
}

async function editTask(): Promise<void> {
  const projects = await api.fetchProjects("false");
  dialog.value = { kind: "task", projects };
}

async function onSaved(): Promise<void> {
  dialog.value = null;
  if (isOnline.value) await load();
}

async function onDeleted(): Promise<void> {
  dialog.value = null;
  await router.replace("/");
}
</script>

<template>
  <RouterLink
    to="/"
    class="inline-flex min-h-9 items-center gap-1 self-start rounded-full pr-3 pl-1.5 text-small text-fg-subtle no-underline transition-colors duration-150 hover:bg-surface-active hover:text-fg"
  >
    <ChevronLeft :size="17" aria-hidden="true" />
    {{ t("header.tracker") }}
  </RouterLink>
  <AppFormError
    v-if="offline.storageError"
    dismissible
    :dismiss-label="t('dialog.close')"
    @dismiss="offline.dismissStorageError"
  >
    {{ t("offline.storageError") }}
  </AppFormError>
  <AppIsland v-if="task === null">
    <AppSkeleton />
  </AppIsland>
  <template v-else>
    <div class="flex flex-wrap items-start gap-x-4 gap-y-5">
      <div class="flex min-w-0 flex-[999_1_520px] flex-col gap-5">
        <div
          v-if="!isActive"
          class="flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-panel bg-surface-active px-4 py-3 text-small text-fg-muted"
        >
          <p class="min-w-0 flex-[1_1_260px]">
            {{ taskArchived ? t("tasks.archivedNotice") : t("tasks.projectArchivedNotice") }}
          </p>
          <AppButton
            v-if="taskArchived"
            variant="outline-primary"
            size="sm"
            class="bg-surface-island"
            :disabled="!isOnline"
            @click="setArchived(false)"
          >
            {{ t("archive.restore") }}
          </AppButton>
        </div>
        <TaskOverview
          :task
          :project
          :active="isActive"
          :running
          :today-sessions="todaySessions"
          :now
          :time-zone
          @edit="editTask"
          @archive="setArchived(true)"
          @delete="dialog = { kind: 'deleteTask', task }"
          @start="startTimer"
          @stop="stopTimer"
        />
        <TaskSessions
          :sessions
          :active="isActive"
          :now
          :time-zone
          @add="dialog = { kind: 'session' }"
          @edit="(session) => (dialog = { kind: 'session', session })"
        />
      </div>
      <div class="flex max-w-full min-w-0 flex-[1_1_320px] flex-col gap-5">
        <TaskDays :sessions="periodSessions" :days :now :time-zone />
        <TaskNotion
          v-if="task.notionPageUrl"
          :page-url="task.notionPageUrl"
          :block-position="task.notionBlockPosition"
          @change-position="setBlockPosition"
        />
      </div>
    </div>

    <SessionDialog
      v-if="dialog?.kind === 'session'"
      :task="sessionTask"
      :session="dialog.session"
      :known-sessions="sessions"
      :time-zone
      @close="dialog = null"
      @saved="onSaved"
    />
    <TaskDialog
      v-if="dialog?.kind === 'task'"
      :projects="dialog.projects"
      :task
      @close="dialog = null"
      @saved="onSaved"
    />
    <TaskDeleteDialog
      v-if="dialog?.kind === 'deleteTask'"
      :task="dialog.task"
      @close="dialog = null"
      @deleted="onDeleted"
    />
  </template>
</template>
