<script setup lang="ts">
import {
  calendarWeek,
  lastDays,
  shiftDay,
  type DayRange,
  type HiddenGap,
  type NotionDatabase,
  type Project,
  type Session,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import * as api from "../api.ts";
import { useAutoRefresh } from "../auto-refresh.ts";
import LaunchIsland from "../components/LaunchIsland.vue";
import NotionPagesDialog from "../components/NotionPagesDialog.vue";
import ProjectDialog from "../components/ProjectDialog.vue";
import SessionDialog, {
  type SessionRange,
  type SessionTask,
} from "../components/SessionDialog.vue";
import SummaryIsland from "../components/SummaryIsland.vue";
import TaskDeleteDialog from "../components/TaskDeleteDialog.vue";
import TaskDialog from "../components/TaskDialog.vue";
import type { NewTaskRequest } from "../components/TaskPicker.vue";
import TimelineIsland from "../components/TimelineIsland.vue";
import TimelineWeek from "../components/TimelineWeek.vue";
import AppFormError from "../components/ui/AppFormError.vue";
import AppIsland from "../components/ui/AppIsland.vue";
import AppSkeleton from "../components/ui/AppSkeleton.vue";
import { isOnline } from "../connection.ts";
import { secondsByTask, startedIn } from "../day-sessions.ts";
import { projectActiveSessions, projectPeriodSessions } from "../offline/projection.ts";
import { isLocalId, StorageWriteError } from "../offline/types.ts";
import { serverNowMs, useServerNow } from "../server-clock.ts";
import { useOfflineStore } from "../stores/offline.ts";
import { useSessionStore } from "../stores/session.ts";
import { recentTasks } from "../task-picker.ts";
import { changeTimer } from "../timers.ts";

type OpenDialog =
  | { kind: "newSession"; range?: SessionRange }
  | { kind: "session"; session: SessionWithTask }
  | { kind: "project"; project?: Project }
  | { kind: "task"; task?: Task }
  | { kind: "deleteTask"; task: Task }
  | { kind: "notionPages" };

const WEEK_DAYS = 7;
const MS_PER_MINUTE = 60_000;

const { t } = useI18n();
const account = useSessionStore();
const offline = useOfflineStore();
const projects = ref<Project[]>([]);
const tasks = ref<Task[]>([]);
const serverRunning = ref<SessionWithTask[]>([]);
const serverWeekSessions = ref<SessionWithTask[]>([]);
const serverTodaySessions = ref<SessionWithTask[]>([]);
const hiddenGaps = shallowRef<HiddenGap[]>([]);
const pendingHiddenGaps = shallowRef<HiddenGap[]>([]);
const notionDatabases = ref<NotionDatabase[]>([]);
const loaded = ref(false);
const dialog = ref<OpenDialog | null>(null);
const pastDay = shallowRef<DayRange>();
const browsedWeek = ref<string>();
const loadedDay = shallowRef<DayRange>();
const failedDay = shallowRef<DayRange>();
const now = useServerNow();
let latestReload = 0;
let latestDayReload = 0;

const timeZone = computed(() => account.user?.timezone ?? null);
const currentMinute = computed(() => Math.floor(now.value / MS_PER_MINUTE));
const today = computed<DayRange>((previous) => {
  const currentIso = new Date(currentMinute.value * MS_PER_MINUTE).toISOString();
  const day = shiftDay(currentIso, timeZone.value, 0);
  return previous?.from === day.from && previous.to === day.to ? previous : day;
});
const selectedDay = computed(() => pastDay.value ?? today.value);
const selectedDayLoaded = computed(
  () =>
    loadedDay.value?.from === selectedDay.value.from && loadedDay.value.to === selectedDay.value.to,
);
const dayStatus = computed(() => {
  if (selectedDayLoaded.value) return "ready";
  return failedDay.value === selectedDay.value ? "error" : "loading";
});
const isToday = computed(() => pastDay.value === undefined);
const week = computed(() =>
  calendarWeek(browsedWeek.value ?? selectedDay.value.from, timeZone.value),
);
const summaryDays = computed(() => lastDays(selectedDay.value.from, timeZone.value, WEEK_DAYS));

const tasksById = computed(() => new Map(tasks.value.map((task) => [task.id, task])));
const running = computed(() =>
  applyLiveNotes(
    projectActiveSessions(serverRunning.value, offline.records, tasksById.value, now.value),
  ),
);
const weekSessions = computed(() => {
  const fromMs = Date.parse(summaryDays.value[0]?.from ?? selectedDay.value.from);
  const toMs = Date.parse(selectedDay.value.to);
  return applyLiveNotes(
    projectPeriodSessions(
      serverWeekSessions.value,
      offline.records,
      tasksById.value,
      fromMs,
      toMs,
      now.value,
    ),
  );
});
const recentTodaySessions = computed(() =>
  applyLiveNotes(
    projectPeriodSessions(
      serverTodaySessions.value,
      offline.records,
      tasksById.value,
      Date.parse(today.value.from),
      Date.parse(today.value.to),
      now.value,
    ),
  ),
);

const selectedSessions = computed(() => startedIn(selectedDay.value, weekSessions.value));
const todaySessions = computed(() => startedIn(today.value, recentTodaySessions.value));
const todaySecByTask = computed(() => secondsByTask(todaySessions.value, now.value));
const effectiveHiddenGaps = computed(() => [...hiddenGaps.value, ...pendingHiddenGaps.value]);
const projectsById = computed(
  () => new Map(projects.value.map((project) => [project.id, project])),
);
const activeProjects = computed(() => projects.value.filter((project) => !project.archived));
const knownSessions = computed<Session[]>(() => {
  const byId = new Map<string, Session>();
  for (const session of [...weekSessions.value, ...recentTodaySessions.value, ...running.value]) {
    byId.set(session.id, session);
  }
  return [...byId.values()];
});

const lastStartedTaskId = computed(() => recentTasks(tasks.value, 1)[0]?.id ?? null);

onMounted(() => {
  hydrateFromSnapshot();
  void reload();
  void loadNotionDatabases();
});
useAutoRefresh(reload);
watch([today, selectedDay], reloadDays);
watch(
  () => offline.syncVersion,
  () => {
    if (isOnline.value && account.user !== null) void reload();
  },
);
watch(
  () => account.user?.id,
  () => {
    hydrateFromSnapshot();
    if (account.user !== null) void reload();
  },
);

function applyLiveNotes(sessions: SessionWithTask[]): SessionWithTask[] {
  const notes = offline.liveNotes;
  if (Object.keys(notes).length === 0) return sessions;
  return sessions.map((session) => {
    const live = notes[session.id];
    return live === undefined ? session : { ...session, note: live.text };
  });
}

function hydrateFromSnapshot(): void {
  const snap = offline.snapshot;
  if (snap === null || snap.userId !== account.user?.id) return;
  projects.value = snap.projects;
  tasks.value = snap.tasks;
  serverRunning.value = snap.activeSessions;
  if (snap.lastDay !== null) {
    const savedDay = snap.lastDay.day;
    if (!isOnline.value && (savedDay.from !== today.value.from || savedDay.to !== today.value.to)) {
      pastDay.value = savedDay;
    }
    serverWeekSessions.value = snap.lastDay.weekSessions;
    serverTodaySessions.value = snap.lastDay.todaySessions;
    hiddenGaps.value = snap.lastDay.hiddenGaps;
    loadedDay.value = savedDay;
    failedDay.value = undefined;
  }
  if (
    snap.tasks.length > 0 ||
    snap.projects.length > 0 ||
    snap.activeSessions.length > 0 ||
    snap.lastDay !== null
  ) {
    loaded.value = true;
  }
}

function selectDay(day: DayRange): void {
  browsedWeek.value = undefined;
  pastDay.value = day.from < today.value.from ? day : undefined;
}

function moveWeek(direction: -1 | 1): void {
  const firstDay = week.value.find(({ range }) => range !== null)?.range;
  if (!firstDay) return;
  const zone = timeZone.value;
  const target = shiftDay(firstDay.from, zone, direction * WEEK_DAYS).from;
  const containsSelected = calendarWeek(target, zone).some(
    ({ range }) => range?.from === selectedDay.value.from,
  );
  browsedWeek.value = containsSelected ? undefined : target;
}

async function reload(): Promise<void> {
  const liveNotes = offline.liveNotes;
  const [overviewLoaded, daysLoaded] = await Promise.all([reloadOverview(), reloadDays()]);
  if (overviewLoaded && daysLoaded) offline.clearRefreshedNotes(liveNotes);
}

async function reloadOverview(): Promise<boolean> {
  const reloadNumber = ++latestReload;
  try {
    const [nextProjects, nextTasks, nextRunning] = await Promise.all([
      api.fetchProjects("all"),
      api.fetchTasks("false"),
      api.fetchActiveSessions(),
    ]);
    if (reloadNumber !== latestReload) return false;
    projects.value = nextProjects;
    tasks.value = nextTasks;
    serverRunning.value = nextRunning;
    loaded.value = true;
    if (account.user !== null) {
      offline.saveHomeOverview(account.user, nextProjects, nextTasks, nextRunning);
    }
    return true;
  } catch (error) {
    if (error instanceof api.HttpError && error.status === 401) {
      offline.pauseForUnauthorized();
      return false;
    }
    if (error instanceof api.NetworkError) return false;
    throw error;
  }
}

async function reloadDays(): Promise<boolean> {
  const reloadNumber = ++latestDayReload;
  const day = selectedDay.value;
  const current = today.value;
  const from = summaryDays.value[0]?.from ?? day.from;
  const hiddenCount = hiddenGaps.value.length;
  try {
    const [sessions, gaps, currentSessions] = await Promise.all([
      api.fetchPeriodSessions(from, day.to),
      api.fetchHiddenGaps(day.from, day.to),
      isToday.value ? undefined : api.fetchPeriodSessions(current.from, current.to),
    ]);
    if (reloadNumber !== latestDayReload) return false;
    serverWeekSessions.value = sessions;
    const nextToday = currentSessions ?? startedIn(current, sessions);
    serverTodaySessions.value = nextToday;
    const nextGaps = [...gaps, ...hiddenGaps.value.slice(hiddenCount)];
    hiddenGaps.value = nextGaps;
    loadedDay.value = day;
    failedDay.value = undefined;
    if (account.user !== null) {
      offline.saveHomeDay(
        account.user,
        day,
        !isToday.value,
        from,
        day.to,
        sessions,
        nextToday,
        nextGaps,
      );
    }
    return true;
  } catch (error) {
    if (error instanceof api.HttpError && error.status === 401) {
      offline.pauseForUnauthorized();
      return false;
    }
    if (reloadNumber === latestDayReload) failedDay.value = day;
    if (
      error instanceof api.NetworkError ||
      (error instanceof api.HttpError && error.status >= 500)
    ) {
      return false;
    }
    throw error;
  }
}

async function loadNotionDatabases(): Promise<void> {
  try {
    notionDatabases.value = (await api.fetchNotionConnection())?.databases ?? [];
  } catch (error) {
    if (error instanceof api.NetworkError) return;
    if (error instanceof api.HttpError && error.status === 401) return;
    throw error;
  }
}

async function changeAndReload(change: () => Promise<unknown>): Promise<void> {
  await change();
  if (isOnline.value) await reload();
}

async function hideGap(gap: HiddenGap): Promise<void> {
  if (!isOnline.value) return;
  pendingHiddenGaps.value = [...pendingHiddenGaps.value, gap];
  try {
    await api.hideGap(gap);
    hiddenGaps.value = [...hiddenGaps.value, gap];
  } catch (error) {
    if (!(error instanceof api.NetworkError)) throw error;
  } finally {
    pendingHiddenGaps.value = pendingHiddenGaps.value.filter((pending) => pending !== gap);
  }
}

async function startTask(task: Task): Promise<void> {
  const startedAt = new Date(serverNowMs()).toISOString();
  if (!isOnline.value) {
    await runStorageAction(() => offline.enqueueStart(task, startedAt, running.value.length));
    return;
  }
  const idempotencyKey = crypto.randomUUID();
  try {
    await changeTimer(() => api.startTimer(task.id, undefined, { idempotencyKey }));
    await reload();
  } catch (error) {
    if (!(error instanceof api.NetworkError)) throw error;
    await runStorageAction(() =>
      offline.enqueueStart(task, startedAt, running.value.length, idempotencyKey),
    );
  }
}

function createAndStart({ title, projectId }: NewTaskRequest): Promise<void> {
  return changeAndReload(async () => {
    const task = await api.createTask({ title, projectId });
    await changeTimer(() => api.startTimer(task.id));
  });
}

function togglePin(task: Task): Promise<void> {
  const pinned = !task.pinned;
  tasks.value = tasks.value.map((item) => (item.id === task.id ? { ...item, pinned } : item));
  return changeAndReload(() => api.updateTask(task.id, { pinned }));
}

async function stopSession(session: SessionWithTask): Promise<void> {
  const stoppedAt = new Date(serverNowMs()).toISOString();
  if (!isOnline.value || isLocalId(session.id)) {
    await runStorageAction(() => offline.enqueueStop(session, session.task, stoppedAt));
    return;
  }
  await offline.flushNoteFor(session.id);
  try {
    await changeTimer(() => api.stopSession(session.id));
    await reload();
  } catch (error) {
    if (!(error instanceof api.NetworkError)) throw error;
    await runStorageAction(() => offline.enqueueStop(session, session.task, stoppedAt));
  }
}

async function stopAll(): Promise<void> {
  const sessions = [...running.value];
  const stoppedAt = new Date(serverNowMs()).toISOString();
  if (!isOnline.value || sessions.some((session) => isLocalId(session.id))) {
    await runStorageAction(() => offline.enqueueStopAll(sessions, stoppedAt));
    if (isOnline.value) await offline.flushQueue();
    return;
  }
  for (const session of sessions) await offline.flushNoteFor(session.id);
  const failedNetwork: SessionWithTask[] = [];
  await Promise.all(
    sessions.map(async (session) => {
      try {
        await changeTimer(() => api.stopSession(session.id));
      } catch (error) {
        if (error instanceof api.NetworkError) failedNetwork.push(session);
        else throw error;
      }
    }),
  );
  if (failedNetwork.length > 0) {
    await runStorageAction(() => offline.enqueueStopAll(failedNetwork, stoppedAt));
  }
  if (isOnline.value) await reload();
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

function archiveProject(project: Project): Promise<void> {
  return changeAndReload(() => api.updateProject(project.id, { archived: true }));
}

function archiveTask(task: Task): Promise<void> {
  return changeAndReload(() => api.updateTask(task.id, { archived: true }));
}

function sessionTask(session: SessionWithTask): SessionTask {
  return {
    id: session.task.id,
    title: session.task.title,
    project: projectsById.value.get(session.task.projectId ?? "") ?? null,
  };
}

async function openDialog(next: OpenDialog): Promise<void> {
  await nextTick();
  dialog.value = next;
}

async function onSaved(): Promise<void> {
  dialog.value = null;
  if (isOnline.value) await reload();
}

async function onTaskDeleted(id: string): Promise<void> {
  tasks.value = tasks.value.filter((task) => task.id !== id);
  serverRunning.value = serverRunning.value.filter((session) => session.taskId !== id);
  serverWeekSessions.value = serverWeekSessions.value.filter((session) => session.taskId !== id);
  serverTodaySessions.value = serverTodaySessions.value.filter((session) => session.taskId !== id);
  await onSaved();
}
</script>

<template>
  <AppIsland v-if="!loaded">
    <AppSkeleton />
  </AppIsland>
  <template v-else>
    <AppFormError
      v-if="offline.storageError"
      dismissible
      :dismiss-label="t('dialog.close')"
      @dismiss="offline.dismissStorageError"
    >
      {{ t("offline.storageError") }}
    </AppFormError>
    <LaunchIsland
      :tasks
      :projects
      :running
      :today-sec="todaySecByTask"
      :now
      :time-zone
      :can-add-from-notion="notionDatabases.length > 0"
      @start="startTask"
      @create="createAndStart"
      @pin="togglePin"
      @stop="stopSession"
      @stop-all="stopAll"
      @add-manually="openDialog({ kind: 'newSession' })"
      @new-task="openDialog({ kind: 'task' })"
      @new-project="openDialog({ kind: 'project' })"
      @edit-project="(project) => openDialog({ kind: 'project', project })"
      @archive-project="archiveProject"
      @edit-task="(task) => openDialog({ kind: 'task', task })"
      @delete-task="(task) => openDialog({ kind: 'deleteTask', task })"
      @archive-task="archiveTask"
      @add-from-notion="openDialog({ kind: 'notionPages' })"
    />
    <TimelineWeek
      :days="week"
      :selected="selectedDay"
      :today
      @select="selectDay"
      @shift-week="moveWeek"
    />
    <TimelineIsland
      :sessions="selectedSessions"
      :day="selectedDay"
      :today
      :day-status
      :is-today
      :projects="projectsById"
      :show-gaps="account.user?.showGaps ?? true"
      :hidden-gaps="effectiveHiddenGaps"
      :now
      :time-zone
      @select-day="selectDay"
      @add="openDialog({ kind: 'newSession' })"
      @fill="(range) => openDialog({ kind: 'newSession', range })"
      @hide="hideGap"
      @edit="(session) => openDialog({ kind: 'session', session })"
    />
    <SummaryIsland
      v-if="selectedDayLoaded"
      :week-sessions
      :days="summaryDays"
      :day="selectedDay"
      :is-today
      :projects
      :now
      :time-zone
    />
  </template>

  <SessionDialog
    v-if="dialog?.kind === 'newSession'"
    :time-zone
    :task-picker="{ tasks, projects, todaySec: todaySecByTask }"
    :chosen-task-id="lastStartedTaskId"
    :range="dialog.range"
    :known-sessions
    @close="dialog = null"
    @saved="onSaved"
  />
  <SessionDialog
    v-if="dialog?.kind === 'session'"
    :time-zone
    :session="dialog.session"
    :task="sessionTask(dialog.session)"
    :known-sessions
    link-to-task
    @close="dialog = null"
    @saved="onSaved"
  />
  <ProjectDialog
    v-if="dialog?.kind === 'project'"
    :project="dialog.project"
    @close="dialog = null"
    @saved="onSaved"
  />
  <NotionPagesDialog
    v-if="dialog?.kind === 'notionPages'"
    :databases="notionDatabases"
    :projects="activeProjects"
    @close="dialog = null"
    @linked="reload"
  />
  <TaskDialog
    v-if="dialog?.kind === 'task'"
    :task="dialog.task"
    :projects="activeProjects"
    @close="dialog = null"
    @saved="onSaved"
    @created="reload"
  />
  <TaskDeleteDialog
    v-if="dialog?.kind === 'deleteTask'"
    :task="dialog.task"
    @close="dialog = null"
    @deleted="onTaskDeleted(dialog.task.id)"
  />
</template>
