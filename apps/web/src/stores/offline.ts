import { bindSession, verifySession } from "../api.ts";
import { applyLocalEdit } from "../offline/local-edit.ts";
import {
  MAX_RUNNING_TIMERS,
  type DayRange,
  type HiddenGap,
  type Project,
  type Session,
  type SessionFieldEditedAt,
  type SessionWithTask,
  type Task,
  type UpdateSessionBody,
  type User,
} from "@stt/shared";
import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import { isOnline, markOnline, onReconnect } from "../connection.ts";
import {
  changeQueue,
  forgetLastUser,
  deleteUserData,
  listUserQueue,
  putQueueRecord,
  readLastUserId,
  readSnapshot,
  writeLastUserId,
  writeSnapshot,
} from "../offline/db.ts";
import {
  failedRecords,
  pendingRecords,
  toUnsentView,
  type UnsentItemView,
} from "../offline/projection.ts";
import { broadcastQueueChange, listenQueueChanges, runQueueSync } from "../offline/sync.ts";
import {
  isLocalId,
  LOCAL_ID_PREFIX,
  StorageWriteError,
  type CreateQueueRecord,
  type EditQueueRecord,
  type HomeDaySnapshot,
  type QueueRecord,
  type StartQueueRecord,
  type StopQueueRecord,
  type TaskDetailSnapshot,
  type UserSnapshot,
} from "../offline/types.ts";
import { getClockOffsetMs, restoreClockOffsetMs, serverNowMs } from "../server-clock.ts";

const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const LOCK_RETRY_MS = 300;

type TaskInfo = {
  id: string;
  title: string;
  projectId: string | null;
};

type EditedFields = {
  startedAt: string;
  endedAt: string | null;
  note: string;
};

type NoteFlusher = () => Promise<void>;
type LiveNote = { text: string; confirmed: boolean };

export const useOfflineStore = defineStore("offline", () => {
  const ownerUserId = ref<string | null>(null);
  const records = ref<QueueRecord[]>([]);
  const snapshot = shallowRef<UserSnapshot | null>(null);
  const syncing = ref(false);
  const temporaryError = ref(false);
  const authPaused = ref(false);
  const storageError = ref(false);
  const unsentOpen = ref(false);
  const syncVersion = ref(0);
  const liveNotes = shallowRef<Record<string, LiveNote>>({});

  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let flushRunning = false;
  let flushQueued = false;
  let writeChain: Promise<void> = Promise.resolve();
  let lastCreatedAt = 0;
  const noteFlushers = new Map<string, NoteFlusher>();
  let listenersAttached = false;

  const pending = computed(() => pendingRecords(records.value));
  const failed = computed(() => failedRecords(records.value));
  const pendingCount = computed(() => pending.value.length);
  const failedCount = computed(() => failed.value.length);
  const hasUnsentChanges = computed(() => pendingCount.value > 0 || failedCount.value > 0);

  const tasksById = computed(() => {
    const map = new Map<string, Task>();
    for (const task of snapshot.value?.tasks ?? []) map.set(task.id, task);
    for (const detail of Object.values(snapshot.value?.taskDetails ?? {})) {
      if (!map.has(detail.task.id)) map.set(detail.task.id, detail.task);
    }
    return map;
  });

  const projectsById = computed(() => {
    const map = new Map<string, Project>();
    for (const project of snapshot.value?.projects ?? []) map.set(project.id, project);
    for (const detail of Object.values(snapshot.value?.taskDetails ?? {})) {
      if (detail.project !== null && !map.has(detail.project.id)) {
        map.set(detail.project.id, detail.project);
      }
    }
    return map;
  });

  const unsentItems = computed<UnsentItemView[]>(() =>
    failed.value.map((record) => toUnsentView(record, tasksById.value, projectsById.value)),
  );

  function ensureListeners(): void {
    if (listenersAttached) return;
    listenersAttached = true;
    onReconnect(() => void resumeQueue());
    listenQueueChanges((changedUserId, source) => {
      if (source === "account") {
        if (ownerUserId.value !== null) void checkOwner();
        return;
      }
      if (changedUserId !== ownerUserId.value) return;
      if (source === "server" && navigator.onLine) markOnline();
      void reloadQueueFromDb(source === "server").then(() => {
        syncVersion.value += 1;
      });
    });
  }

  async function resumeQueue(): Promise<void> {
    const userId = ownerUserId.value;
    if (userId === null || pendingCount.value === 0) return;
    if (authPaused.value) {
      if (!(await verifySession(userId)) || userId !== ownerUserId.value) return;
      authPaused.value = false;
    }
    await flushQueue();
  }

  async function checkOwner(): Promise<void> {
    const userId = ownerUserId.value;
    if (userId !== null && (await readLastUserId()) !== userId && ownerUserId.value === userId)
      pauseForUnauthorized();
  }

  function nextTimestamp(after = 0): number {
    const current = Date.now();
    lastCreatedAt = Math.max(current, lastCreatedAt + 1, after + 1);
    return lastCreatedAt;
  }

  function serializedWrite<Result>(action: () => Promise<Result>): Promise<Result> {
    const next = writeChain.then(action, action);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function reloadQueueFromDb(confirmed = false): Promise<void> {
    const userId = ownerUserId.value;
    if (userId === null) {
      records.value = [];
      return;
    }
    const [stored, latest] = await Promise.all([
      listUserQueue(userId),
      confirmed ? readSnapshot(userId) : null,
    ]);
    if (ownerUserId.value !== userId) return;
    if (latest && latest.lastConfirmation !== snapshot.value?.lastConfirmation)
      snapshot.value = latest;
    records.value = stored;
    if (failed.value.length === 0) unsentOpen.value = false;
  }

  async function activateUser(user: User): Promise<void> {
    ensureListeners();
    clearRetryTimer();
    const switching = ownerUserId.value !== user.id;
    ownerUserId.value = user.id;
    bindSession(user.id, pauseForUnauthorized);
    authPaused.value = false;
    temporaryError.value = false;
    storageError.value = false;
    if (switching) {
      records.value = [];
      snapshot.value = null;
      liveNotes.value = {};
      unsentOpen.value = false;
    }
    await writeLastUserId(user.id).catch(() => undefined);
    if (ownerUserId.value !== user.id) return;
    broadcastQueueChange(user.id, "account");
    if (switching) {
      const stored = await readSnapshot(user.id);
      if (ownerUserId.value !== user.id) return;
      snapshot.value ??= stored;
    }
    updateUserProfile(user);
    await serializedWrite(reloadQueueFromDb);
    if (ownerUserId.value !== user.id) return;
    if (isOnline.value && pending.value.length > 0) void flushQueue();
  }

  async function restoreOfflineUser(): Promise<User | null> {
    ensureListeners();
    const lastUserId = await readLastUserId();
    if (lastUserId === null) return null;
    const [storedSnapshot, storedQueue] = await Promise.all([
      readSnapshot(lastUserId),
      listUserQueue(lastUserId),
    ]);
    if (storedSnapshot === null) return null;
    ownerUserId.value = lastUserId;
    bindSession(lastUserId, pauseForUnauthorized);
    authPaused.value = true;
    snapshot.value = storedSnapshot;
    records.value = storedQueue;
    restoreClockOffsetMs(storedSnapshot.clockOffsetMs);
    return storedSnapshot.user;
  }

  async function hideOnLogout(): Promise<void> {
    const userId = ownerUserId.value;
    resetOwner(false);
    if (userId !== null) {
      await forgetLastUser(userId).catch(() => undefined);
      broadcastQueueChange(userId, "account");
    }
  }

  async function clearOnDeleteAccount(userId: string): Promise<void> {
    await hideOnLogout();
    await deleteUserData(userId).catch(() => undefined);
  }

  function pauseForUnauthorized(userId = ownerUserId.value): void {
    resetOwner(true);
    if (userId !== null) {
      void forgetLastUser(userId)
        .then(() => broadcastQueueChange(userId, "account"))
        .catch(() => undefined);
    }
  }

  function resetOwner(paused: boolean): void {
    bindSession(null);
    clearRetryTimer();
    authPaused.value = paused;
    storageError.value = false;
    retryAttempt = 0;
    syncing.value = false;
    temporaryError.value = false;
    ownerUserId.value = null;
    records.value = [];
    snapshot.value = null;
    unsentOpen.value = false;
    liveNotes.value = {};
  }

  function updateUserProfile(user: User): void {
    if (ownerUserId.value !== user.id) return;
    const base = snapshot.value ?? emptySnapshot(user);
    const next: UserSnapshot = {
      ...base,
      user,
      clockOffsetMs: getClockOffsetMs(),
      updatedAt: Date.now(),
    };
    snapshot.value = next;
    void writeSnapshot(next).catch(() => undefined);
  }

  function saveHomeOverview(
    user: User,
    projects: Project[],
    tasks: Task[],
    activeSessions: SessionWithTask[],
  ): void {
    if (ownerUserId.value !== user.id) return;
    const base = snapshot.value ?? emptySnapshot(user);
    const next: UserSnapshot = {
      ...base,
      user,
      clockOffsetMs: getClockOffsetMs(),
      projects,
      tasks,
      activeSessions,
      updatedAt: Date.now(),
    };
    snapshot.value = next;
    void writeSnapshot(next).catch(() => undefined);
  }

  function saveHomeDay(
    user: User,
    day: DayRange,
    isPast: boolean,
    from: string,
    to: string,
    weekSessions: SessionWithTask[],
    todaySessions: SessionWithTask[],
    hiddenGaps: HiddenGap[],
  ): void {
    if (ownerUserId.value !== user.id) return;
    const base = snapshot.value ?? emptySnapshot(user);
    const lastDay: HomeDaySnapshot = {
      day,
      isPast,
      from,
      to,
      weekSessions,
      todaySessions,
      hiddenGaps,
    };
    const next: UserSnapshot = {
      ...base,
      user,
      clockOffsetMs: getClockOffsetMs(),
      lastDay,
      updatedAt: Date.now(),
    };
    snapshot.value = next;
    void writeSnapshot(next).catch(() => undefined);
  }

  function saveTaskDetail(
    user: User,
    task: Task,
    project: Project | null,
    sessions: Session[],
    periodSessions: SessionWithTask[],
  ): void {
    if (ownerUserId.value !== user.id) return;
    const base = snapshot.value ?? emptySnapshot(user);
    const detail: TaskDetailSnapshot = {
      task,
      project,
      sessions,
      periodSessions,
      updatedAt: Date.now(),
    };
    const next: UserSnapshot = {
      ...base,
      user,
      clockOffsetMs: getClockOffsetMs(),
      taskDetails: { ...base.taskDetails, [task.id]: detail },
      updatedAt: Date.now(),
    };
    snapshot.value = next;
    void writeSnapshot(next).catch(() => undefined);
  }

  function setLiveNote(sessionId: string, note: string | null): void {
    if (note === null) {
      liveNotes.value = Object.fromEntries(
        Object.entries(liveNotes.value).filter(([id]) => id !== sessionId),
      );
      return;
    }
    liveNotes.value = { ...liveNotes.value, [sessionId]: { text: note, confirmed: false } };
  }

  function confirmLiveNote(sessionId: string, text: string): void {
    liveNotes.value = { ...liveNotes.value, [sessionId]: { text, confirmed: true } };
    syncVersion.value += 1;
  }

  function clearRefreshedNotes(notesAtStart: Record<string, LiveNote>): void {
    const notes = Object.entries(liveNotes.value);
    const remaining = notes.filter(([id, note]) => !note.confirmed || notesAtStart[id] !== note);
    if (remaining.length !== notes.length) liveNotes.value = Object.fromEntries(remaining);
  }

  function hasPendingNote(sessionId: string): boolean {
    return pending.value.some(
      (record) =>
        (record.kind === "start" && record.localSessionId === sessionId) ||
        (record.kind === "edit" &&
          record.sessionId === sessionId &&
          record.changes.note !== undefined),
    );
  }

  function registerNoteFlusher(sessionId: string, flush: NoteFlusher): () => void {
    noteFlushers.set(sessionId, flush);
    return () => {
      if (noteFlushers.get(sessionId) === flush) noteFlushers.delete(sessionId);
    };
  }

  async function flushNoteFor(sessionId: string): Promise<void> {
    const flush = noteFlushers.get(sessionId);
    if (flush !== undefined) await flush();
  }

  function reportStorageError(): void {
    storageError.value = true;
  }

  function dismissStorageError(): void {
    storageError.value = false;
  }

  function openUnsentDialog(): void {
    if (failed.value.length > 0) unsentOpen.value = true;
  }

  function closeUnsentDialog(): void {
    unsentOpen.value = false;
  }

  function requireUserId(): string {
    const userId = ownerUserId.value;
    if (userId === null) throw new StorageWriteError(new Error("No active user"));
    return userId;
  }

  async function enqueueStart(
    task: TaskInfo,
    startedAt: string,
    activeCount: number,
    sent?: { idempotencyKey: string; retryAt: number },
  ): Promise<StartQueueRecord | null> {
    if (activeCount >= MAX_RUNNING_TIMERS) return null;
    const userId = requireUserId();
    return serializedWrite(async () => {
      const record: StartQueueRecord = {
        id: crypto.randomUUID(),
        userId,
        kind: "start",
        localSessionId: `${LOCAL_ID_PREFIX}${crypto.randomUUID()}`,
        taskId: task.id,
        taskTitle: task.title,
        projectId: task.projectId,
        startedAt,
        note: "",
        noteEditedAt: null,
        idempotencyKey: sent?.idempotencyKey ?? crypto.randomUUID(),
        attempted: sent !== undefined,
        retryAt: sent?.retryAt,
        createdAt: nextTimestamp(),
        status: "pending",
      };
      await putQueueRecord(record);
      if (userId !== ownerUserId.value) return null;
      await queueUpdated(userId);
      return record;
    });
  }

  async function enqueueStopAll(
    sessions: SessionWithTask[],
    stoppedAt: string,
    sent?: { idempotencyKey: string; retryAt: number },
  ): Promise<void> {
    const userId = requireUserId();
    for (const session of sessions) await flushNoteFor(session.id);
    await serializedWrite(async () => {
      if (ownerUserId.value !== userId) return;
      await changeQueue(
        userId,
        (all, links) => {
          const put: QueueRecord[] = [];
          for (const session of sessions) {
            const local = all.find(
              (r): r is StartQueueRecord => r.kind === "start" && r.localSessionId === session.id,
            );
            const link = links.get(session.id);
            if (isLocalId(session.id) && !link && !local) throw new StorageWriteError();
            if (local && !local.attempted) {
              const endedAt =
                Date.parse(stoppedAt) < Date.parse(local.startedAt) ? local.startedAt : stoppedAt;
              put.push(applyLocalEdit(local, { endedAt }, {}));
              continue;
            }
            const stop: StopQueueRecord = {
              id: crypto.randomUUID(),
              userId,
              kind: "stop",
              sessionId: link?.id ?? session.id,
              runId: session.runId ?? link?.runId ?? null,
              taskId: session.task.id,
              taskTitle: session.task.title,
              projectId: session.task.projectId,
              startedAt: session.startedAt,
              stoppedAt,
              note: session.note,
              idempotencyKey: sent?.idempotencyKey ?? crypto.randomUUID(),
              attempted: sent !== undefined,
              retryAt: sent?.retryAt,
              createdAt: nextTimestamp(all.at(-1)?.createdAt),
              status: "pending",
            };
            put.push(stop);
          }
          return { result: undefined, put };
        },
        sessions.map((item) => item.id),
      );
      for (const session of sessions) if (isLocalId(session.id)) setLiveNote(session.id, null);
      await queueUpdated(userId);
    });
  }

  async function queueUpdated(userId: string): Promise<void> {
    if (ownerUserId.value !== userId) return;
    await reloadQueueFromDb();
    storageError.value = false;
    broadcastQueueChange(userId);
    if (isOnline.value && !authPaused.value) void flushQueue();
  }

  async function enqueueCreate(
    task: TaskInfo,
    data: { startedAt: string; endedAt: string; note: string },
    idempotencyKey: string = crypto.randomUUID(),
    retryAt?: number,
  ): Promise<CreateQueueRecord> {
    const userId = requireUserId();
    return serializedWrite(async () => {
      const record: CreateQueueRecord = {
        id: crypto.randomUUID(),
        userId,
        kind: "create",
        localSessionId: `${LOCAL_ID_PREFIX}${crypto.randomUUID()}`,
        taskId: task.id,
        taskTitle: task.title,
        projectId: task.projectId,
        startedAt: data.startedAt,
        endedAt: data.endedAt,
        note: data.note,
        idempotencyKey,
        attempted: retryAt !== undefined,
        retryAt,
        createdAt: nextTimestamp(),
        status: "pending",
      };
      await putQueueRecord(record);
      await queueUpdated(userId);
      return record;
    });
  }

  async function enqueueEdit(
    session: Session,
    task: TaskInfo,
    changes: Pick<UpdateSessionBody, "startedAt" | "endedAt" | "note">,
    fieldEditedAt: SessionFieldEditedAt,
    idempotencyKey: string = crypto.randomUUID(),
    retryAt?: number,
  ): Promise<void> {
    const userId = requireUserId();
    await serializedWrite(async () => {
      if (ownerUserId.value !== userId) return;
      await changeQueue(
        userId,
        (all, links) => {
          const local = all.find(
            (record): record is StartQueueRecord | CreateQueueRecord =>
              (record.kind === "start" || record.kind === "create") &&
              record.localSessionId === session.id,
          );
          const link = links.get(session.id);
          if (isLocalId(session.id) && !link && !local) throw new StorageWriteError();
          if (local && !local.attempted) {
            return { result: undefined, put: [applyLocalEdit(local, changes, fieldEditedAt)] };
          }
          const sessionId = link?.id ?? session.id;
          const previous = all.findLast(
            (item) =>
              (item.kind === "stop" || item.kind === "edit") && item.sessionId === sessionId,
          );
          if (
            retryAt === undefined &&
            previous?.kind === "edit" &&
            !previous.attempted &&
            previous.status === "pending"
          ) {
            const merged: EditQueueRecord = {
              ...previous,
              changes: { ...previous.changes, ...changes },
              fieldEditedAt: { ...previous.fieldEditedAt, ...fieldEditedAt },
              idempotencyKey: crypto.randomUUID(),
            };
            return { result: undefined, put: [merged] };
          }
          const edit: EditQueueRecord = {
            id: crypto.randomUUID(),
            userId,
            kind: "edit",
            sessionId,
            taskId: task.id,
            taskTitle: task.title,
            projectId: task.projectId,
            baseStartedAt: session.startedAt,
            baseEndedAt: session.endedAt,
            baseNote: session.note,
            changes,
            fieldEditedAt,
            idempotencyKey,
            attempted: retryAt !== undefined,
            retryAt,
            createdAt: nextTimestamp(all.at(-1)?.createdAt),
            status: "pending",
          };
          return { result: undefined, put: [edit] };
        },
        [session.id],
      );
      await queueUpdated(userId);
    });
  }

  async function fixFailedRecord(recordId: string, edited: EditedFields): Promise<void> {
    const userId = requireUserId();
    const nowIso = new Date(serverNowMs()).toISOString();
    await serializedWrite(async () => {
      const existing = records.value.find((item) => item.id === recordId);
      if (existing === undefined) return;
      const fixed = buildFixedRecord(existing, edited, nowIso);
      await putQueueRecord(fixed);
      records.value = records.value.map((item) => (item.id === fixed.id ? fixed : item));
      if (failed.value.length === 0) unsentOpen.value = false;
      broadcastQueueChange(userId);
    });
    if (isOnline.value && !authPaused.value) await flushQueue();
  }

  async function retryFailedRecord(recordId: string): Promise<void> {
    const userId = requireUserId();
    await serializedWrite(async () => {
      const existing = records.value.find((item) => item.id === recordId);
      if (existing === undefined) return;
      const retried: QueueRecord = { ...existing, status: "pending", failure: undefined };
      await putQueueRecord(retried);
      records.value = records.value.map((item) => (item.id === retried.id ? retried : item));
      broadcastQueueChange(userId);
    });
    if (isOnline.value && !authPaused.value) await flushQueue();
  }

  async function discardFailedRecord(recordId: string): Promise<void> {
    const userId = requireUserId();
    await serializedWrite(async () => {
      const existing = records.value.find((item) => item.id === recordId);
      if (existing === undefined) return;
      await changeQueue(userId, (all) => ({
        result: undefined,
        remove: collectDependentIds(all, existing),
      }));
      const toDelete = collectDependentIds(records.value, existing);
      const removedSet = new Set(toDelete);
      records.value = records.value.filter((item) => !removedSet.has(item.id));
      if (failed.value.length === 0) unsentOpen.value = false;
      broadcastQueueChange(userId);
    });
  }

  async function flushQueue(): Promise<void> {
    const userId = ownerUserId.value;
    if (userId === null || authPaused.value) return;
    if (flushRunning) {
      flushQueued = true;
      return;
    }
    if (!navigator.onLine) return;
    flushRunning = true;
    try {
      await reloadQueueFromDb();
      if (ownerUserId.value !== userId || authPaused.value) return;
      if (pending.value.length === 0) {
        temporaryError.value = false;
        clearRetryTimer();
        return;
      }
      clearRetryTimer();
      syncing.value = true;
      temporaryError.value = false;
      const outcome = await runQueueSync(
        userId,
        () => reloadQueueFromDb(true),
        () => ownerUserId.value === userId && !authPaused.value,
        backoffMs(retryAttempt),
      );
      if (ownerUserId.value !== userId) return;
      await reloadQueueFromDb(true);
      if (outcome.unauthorized) {
        pauseForUnauthorized();
        temporaryError.value = false;
        return;
      }
      if (outcome.changed) {
        retryAttempt = 0;
        syncVersion.value += 1;
      }
      if (outcome.deferredByLock) {
        scheduleRetry(LOCK_RETRY_MS);
        return;
      }
      if (outcome.temporaryError) {
        if (navigator.onLine) {
          temporaryError.value = true;
          const delay = outcome.retryAfterMs ?? backoffMs(retryAttempt);
          retryAttempt += 1;
          scheduleRetry(delay);
        }
        return;
      }
      retryAttempt = 0;
      temporaryError.value = false;
    } catch (error) {
      if (!(error instanceof StorageWriteError)) throw error;
      if (ownerUserId.value === userId) {
        reportStorageError();
        temporaryError.value = true;
        scheduleRetry(backoffMs(retryAttempt++));
      }
    } finally {
      syncing.value = false;
      flushRunning = false;
      if (flushQueued) {
        flushQueued = false;
        if (ownerUserId.value !== null && !retryTimer && !authPaused.value && isOnline.value) {
          void flushQueue();
        }
      }
    }
  }

  function scheduleRetry(delayMs: number): void {
    clearRetryTimer();
    retryTimer = setTimeout(
      () => {
        retryTimer = undefined;
        if (ownerUserId.value !== null && !authPaused.value && navigator.onLine) {
          void flushQueue();
        }
      },
      Math.max(250, delayMs),
    );
  }

  function clearRetryTimer(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  return {
    ownerUserId,
    records,
    snapshot,
    pending,
    failed,
    pendingCount,
    failedCount,
    hasUnsentChanges,
    unsentItems,
    syncing,
    temporaryError,
    authPaused,
    storageError,
    unsentOpen,
    syncVersion,
    liveNotes,
    confirmLiveNote,
    clearRefreshedNotes,
    tasksById,
    projectsById,
    activateUser,
    restoreOfflineUser,
    hideOnLogout,
    clearOnDeleteAccount,
    pauseForUnauthorized,
    updateUserProfile,
    saveHomeOverview,
    saveHomeDay,
    saveTaskDetail,
    setLiveNote,
    hasPendingNote,
    registerNoteFlusher,
    flushNoteFor,
    reportStorageError,
    dismissStorageError,
    openUnsentDialog,
    closeUnsentDialog,
    enqueueStart,
    enqueueStopAll,
    enqueueCreate,
    enqueueEdit,
    fixFailedRecord,
    retryFailedRecord,
    discardFailedRecord,
    flushQueue,
  };
});

function emptySnapshot(user: User): UserSnapshot {
  return {
    userId: user.id,
    user,
    clockOffsetMs: getClockOffsetMs(),
    projects: [],
    tasks: [],
    activeSessions: [],
    lastDay: null,
    taskDetails: {},
    updatedAt: Date.now(),
  };
}

function buildFixedRecord(
  existing: QueueRecord,
  edited: EditedFields,
  nowIso: string,
): QueueRecord {
  if (existing.kind === "create") {
    return {
      ...existing,
      startedAt: edited.startedAt,
      endedAt: edited.endedAt ?? existing.endedAt,
      note: edited.note,
      idempotencyKey: crypto.randomUUID(),
      status: "pending",
      failure: undefined,
    };
  }
  if (existing.kind === "start") {
    if (edited.endedAt !== null) {
      return {
        id: existing.id,
        userId: existing.userId,
        kind: "create",
        localSessionId: existing.localSessionId,
        taskId: existing.taskId,
        taskTitle: existing.taskTitle,
        projectId: existing.projectId,
        startedAt: edited.startedAt,
        endedAt: edited.endedAt,
        note: edited.note,
        idempotencyKey: crypto.randomUUID(),
        createdAt: existing.createdAt,
        status: "pending",
      };
    }
    return {
      ...existing,
      startedAt: edited.startedAt,
      note: edited.note,
      noteEditedAt: edited.note !== existing.note ? nowIso : existing.noteEditedAt,
      idempotencyKey: crypto.randomUUID(),
      status: "pending",
      failure: undefined,
    };
  }
  if (existing.kind === "stop") {
    const changes: EditQueueRecord["changes"] = {
      ...(edited.startedAt !== existing.startedAt && { startedAt: edited.startedAt }),
      ...(edited.note !== existing.note && { note: edited.note }),
      ...(edited.endedAt !== null && { endedAt: edited.endedAt }),
    };
    const fieldEditedAt: SessionFieldEditedAt = {
      ...(changes.startedAt !== undefined && { startedAt: nowIso }),
      ...(changes.note !== undefined && { note: nowIso }),
      ...(edited.endedAt !== null && { endedAt: nowIso }),
    };
    return {
      id: existing.id,
      userId: existing.userId,
      kind: "edit",
      sessionId: existing.sessionId,
      taskId: existing.taskId,
      taskTitle: existing.taskTitle,
      projectId: existing.projectId,
      baseStartedAt: existing.startedAt,
      baseEndedAt: existing.stoppedAt,
      baseNote: existing.note,
      changes,
      fieldEditedAt,
      idempotencyKey: crypto.randomUUID(),
      createdAt: existing.createdAt,
      status: "pending",
    };
  }
  const changes = { ...existing.changes };
  const fieldEditedAt = { ...existing.fieldEditedAt };
  if (edited.startedAt !== (changes.startedAt ?? existing.baseStartedAt)) {
    changes.startedAt = edited.startedAt;
    fieldEditedAt.startedAt = nowIso;
  }
  if (edited.endedAt !== null && edited.endedAt !== (changes.endedAt ?? existing.baseEndedAt)) {
    changes.endedAt = edited.endedAt;
    fieldEditedAt.endedAt = nowIso;
  }
  if (edited.note !== (changes.note ?? existing.baseNote)) {
    changes.note = edited.note;
    fieldEditedAt.note = nowIso;
  }
  return {
    ...existing,
    changes,
    fieldEditedAt,
    idempotencyKey: crypto.randomUUID(),
    status: "pending",
    failure: undefined,
  };
}

function collectDependentIds(all: readonly QueueRecord[], root: QueueRecord): string[] {
  if (root.kind === "start" || root.kind === "create") {
    const target = root.localSessionId;
    return all
      .filter(
        (item) =>
          item.id === root.id ||
          ((item.kind === "start" || item.kind === "create") && item.localSessionId === target) ||
          ((item.kind === "stop" || item.kind === "edit") && item.sessionId === target),
      )
      .map((item) => item.id);
  }
  return [root.id];
}

function backoffMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * 2 ** Math.min(attempt, 5));
}
