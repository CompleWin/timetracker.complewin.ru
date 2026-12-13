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
  deleteQueueRecords,
  deleteUserData,
  listUserQueue,
  putQueueRecord,
  putQueueRecords,
  readLastUserId,
  readSnapshot,
  replaceQueueRecords,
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
    onReconnect(() => {
      if (ownerUserId.value !== null && !authPaused.value) void flushQueue();
    });
    listenQueueChanges((changedUserId, source) => {
      if (changedUserId !== ownerUserId.value) return;
      if (source === "server" && navigator.onLine) markOnline();
      void reloadQueueFromDb().then(() => {
        syncVersion.value += 1;
      });
    });
  }

  function nextTimestamp(): number {
    const current = Date.now();
    lastCreatedAt = current > lastCreatedAt ? current : lastCreatedAt + 1;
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

  async function reloadQueueFromDb(): Promise<void> {
    const userId = ownerUserId.value;
    if (userId === null) {
      records.value = [];
      return;
    }
    records.value = await listUserQueue(userId);
    if (failed.value.length === 0) unsentOpen.value = false;
  }

  async function activateUser(user: User): Promise<void> {
    ensureListeners();
    clearRetryTimer();
    const switching = ownerUserId.value !== user.id;
    ownerUserId.value = user.id;
    authPaused.value = false;
    temporaryError.value = false;
    storageError.value = false;
    if (switching) {
      liveNotes.value = {};
      unsentOpen.value = false;
    }
    await writeLastUserId(user.id).catch(() => undefined);
    const [storedSnapshot, storedQueue] = await Promise.all([
      readSnapshot(user.id),
      listUserQueue(user.id),
    ]);
    if (ownerUserId.value !== user.id) return;
    snapshot.value =
      storedSnapshot === null
        ? emptySnapshot(user)
        : { ...storedSnapshot, user, clockOffsetMs: getClockOffsetMs() };
    records.value = storedQueue;
    await writeSnapshot(snapshot.value).catch(() => undefined);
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
    authPaused.value = false;
    snapshot.value = storedSnapshot;
    records.value = storedQueue;
    restoreClockOffsetMs(storedSnapshot.clockOffsetMs);
    return storedSnapshot.user;
  }

  async function hideOnLogout(): Promise<void> {
    clearRetryTimer();
    ownerUserId.value = null;
    records.value = [];
    snapshot.value = null;
    syncing.value = false;
    temporaryError.value = false;
    authPaused.value = false;
    storageError.value = false;
    unsentOpen.value = false;
    liveNotes.value = {};
    await writeLastUserId(null).catch(() => undefined);
  }

  async function clearOnDeleteAccount(userId: string): Promise<void> {
    await hideOnLogout();
    await deleteUserData(userId).catch(() => undefined);
  }

  function pauseForUnauthorized(): void {
    clearRetryTimer();
    authPaused.value = true;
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
        idempotencyKey: crypto.randomUUID(),
        createdAt: nextTimestamp(),
        status: "pending",
      };
      await putQueueRecord(record);
      records.value = [...records.value, record];
      storageError.value = false;
      broadcastQueueChange(userId);
      return record;
    });
  }

  async function enqueueStop(session: Session, task: TaskInfo, stoppedAt: string): Promise<void> {
    await flushNoteFor(session.id);
    const userId = requireUserId();
    await serializedWrite(async () => {
      if (isLocalId(session.id)) {
        const startRecord = pending.value.find(
          (record): record is StartQueueRecord =>
            record.kind === "start" && record.localSessionId === session.id,
        );
        if (startRecord === undefined) return;
        const endedAt =
          Date.parse(stoppedAt) < Date.parse(startRecord.startedAt)
            ? startRecord.startedAt
            : stoppedAt;
        const completed: CreateQueueRecord = {
          id: startRecord.id,
          userId,
          kind: "create",
          localSessionId: startRecord.localSessionId,
          taskId: startRecord.taskId,
          taskTitle: startRecord.taskTitle,
          projectId: startRecord.projectId,
          startedAt: startRecord.startedAt,
          endedAt,
          note: startRecord.note,
          idempotencyKey: crypto.randomUUID(),
          createdAt: startRecord.createdAt,
          status: "pending",
        };
        await putQueueRecord(completed);
        records.value = records.value.map((item) => (item.id === completed.id ? completed : item));
        setLiveNote(session.id, null);
        storageError.value = false;
        broadcastQueueChange(userId);
        return;
      }

      const stopRecord: StopQueueRecord = {
        id: crypto.randomUUID(),
        userId,
        kind: "stop",
        sessionId: session.id,
        runId: session.runId,
        taskId: task.id,
        taskTitle: task.title,
        projectId: task.projectId,
        startedAt: session.startedAt,
        stoppedAt,
        note: session.note,
        idempotencyKey: crypto.randomUUID(),
        createdAt: nextTimestamp(),
        status: "pending",
      };
      await putQueueRecord(stopRecord);
      records.value = [...records.value, stopRecord];
      storageError.value = false;
      broadcastQueueChange(userId);
    });
  }

  async function enqueueStopAll(sessions: SessionWithTask[], stoppedAt: string): Promise<void> {
    for (const session of sessions) await flushNoteFor(session.id);
    const userId = requireUserId();
    await serializedWrite(async () => {
      const toPut: QueueRecord[] = [];
      const updatedMap = new Map<string, QueueRecord>();
      for (const session of sessions) {
        if (isLocalId(session.id)) {
          const startRecord = pending.value.find(
            (record): record is StartQueueRecord =>
              record.kind === "start" && record.localSessionId === session.id,
          );
          if (startRecord === undefined) continue;
          const endedAt =
            Date.parse(stoppedAt) < Date.parse(startRecord.startedAt)
              ? startRecord.startedAt
              : stoppedAt;
          const completed: CreateQueueRecord = {
            id: startRecord.id,
            userId,
            kind: "create",
            localSessionId: startRecord.localSessionId,
            taskId: startRecord.taskId,
            taskTitle: startRecord.taskTitle,
            projectId: startRecord.projectId,
            startedAt: startRecord.startedAt,
            endedAt,
            note: startRecord.note,
            idempotencyKey: crypto.randomUUID(),
            createdAt: startRecord.createdAt,
            status: "pending",
          };
          toPut.push(completed);
          updatedMap.set(completed.id, completed);
        } else {
          const stopRecord: StopQueueRecord = {
            id: crypto.randomUUID(),
            userId,
            kind: "stop",
            sessionId: session.id,
            runId: session.runId,
            taskId: session.task.id,
            taskTitle: session.task.title,
            projectId: session.task.projectId,
            startedAt: session.startedAt,
            stoppedAt,
            note: session.note,
            idempotencyKey: crypto.randomUUID(),
            createdAt: nextTimestamp(),
            status: "pending",
          };
          toPut.push(stopRecord);
        }
      }
      if (toPut.length === 0) return;
      await putQueueRecords(toPut);
      const added = toPut.filter((item) => !updatedMap.has(item.id));
      records.value = [...records.value.map((item) => updatedMap.get(item.id) ?? item), ...added];
      for (const session of sessions) {
        if (isLocalId(session.id)) setLiveNote(session.id, null);
      }
      storageError.value = false;
      broadcastQueueChange(userId);
    });
  }

  async function enqueueCreate(
    task: TaskInfo,
    data: { startedAt: string; endedAt: string; note: string },
    idempotencyKey: string = crypto.randomUUID(),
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
        createdAt: nextTimestamp(),
        status: "pending",
      };
      await putQueueRecord(record);
      records.value = [...records.value, record];
      storageError.value = false;
      broadcastQueueChange(userId);
      return record;
    });
  }

  async function enqueueEdit(
    session: Session,
    task: TaskInfo,
    changes: Pick<UpdateSessionBody, "startedAt" | "endedAt" | "note">,
    fieldEditedAt: SessionFieldEditedAt,
    idempotencyKey: string = crypto.randomUUID(),
  ): Promise<void> {
    const userId = requireUserId();
    await serializedWrite(async () => {
      if (isLocalId(session.id)) {
        const existing = pending.value.find(
          (record): record is StartQueueRecord | CreateQueueRecord =>
            (record.kind === "start" || record.kind === "create") &&
            record.localSessionId === session.id,
        );
        if (existing === undefined) return;
        const nextRecord = applyLocalEdit(existing, changes, fieldEditedAt);
        await putQueueRecord(nextRecord);
        records.value = records.value.map((item) =>
          item.id === nextRecord.id ? nextRecord : item,
        );
        storageError.value = false;
        broadcastQueueChange(userId);
        return;
      }

      const existingEdit = pending.value.find(
        (record): record is EditQueueRecord =>
          record.kind === "edit" && record.sessionId === session.id,
      );
      if (existingEdit !== undefined && !syncing.value) {
        const merged: EditQueueRecord = {
          ...existingEdit,
          changes: { ...existingEdit.changes, ...changes },
          fieldEditedAt: { ...existingEdit.fieldEditedAt, ...fieldEditedAt },
          idempotencyKey: crypto.randomUUID(),
        };
        await putQueueRecord(merged);
        records.value = records.value.map((item) => (item.id === merged.id ? merged : item));
        storageError.value = false;
        broadcastQueueChange(userId);
        return;
      }

      const editRecord: EditQueueRecord = {
        id: crypto.randomUUID(),
        userId,
        kind: "edit",
        sessionId: session.id,
        taskId: task.id,
        taskTitle: task.title,
        projectId: task.projectId,
        baseStartedAt: session.startedAt,
        baseEndedAt: session.endedAt,
        baseNote: session.note,
        changes,
        fieldEditedAt,
        idempotencyKey,
        createdAt: nextTimestamp(),
        status: "pending",
      };
      await putQueueRecord(editRecord);
      records.value = [...records.value, editRecord];
      storageError.value = false;
      broadcastQueueChange(userId);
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
      const toDelete = collectDependentIds(records.value, existing);
      await deleteQueueRecords(toDelete);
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
    await reloadQueueFromDb();
    if (pending.value.length === 0) {
      temporaryError.value = false;
      clearRetryTimer();
      return;
    }
    clearRetryTimer();
    flushRunning = true;
    syncing.value = true;
    temporaryError.value = false;
    try {
      const outcome = await runQueueSync(userId, reloadQueueFromDb);
      if (ownerUserId.value !== userId) return;
      await reloadQueueFromDb();
      if (outcome.unauthorized) {
        authPaused.value = true;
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
    } finally {
      syncing.value = false;
      flushRunning = false;
      if (flushQueued) {
        flushQueued = false;
        if (ownerUserId.value === userId && !authPaused.value && isOnline.value) {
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
    enqueueStop,
    enqueueStopAll,
    enqueueCreate,
    enqueueEdit,
    fixFailedRecord,
    retryFailedRecord,
    discardFailedRecord,
    flushQueue,
    replaceQueueRecords,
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

function applyLocalEdit(
  existing: StartQueueRecord | CreateQueueRecord,
  changes: Pick<UpdateSessionBody, "startedAt" | "endedAt" | "note">,
  fieldEditedAt: SessionFieldEditedAt,
): StartQueueRecord | CreateQueueRecord {
  const startedAt = changes.startedAt ?? existing.startedAt;
  const note = changes.note ?? existing.note;
  if (existing.kind === "create") {
    return {
      ...existing,
      startedAt,
      endedAt: changes.endedAt ?? existing.endedAt,
      note,
      idempotencyKey: crypto.randomUUID(),
    };
  }
  if (changes.endedAt !== undefined) {
    return {
      id: existing.id,
      userId: existing.userId,
      kind: "create",
      localSessionId: existing.localSessionId,
      taskId: existing.taskId,
      taskTitle: existing.taskTitle,
      projectId: existing.projectId,
      startedAt,
      endedAt: changes.endedAt,
      note,
      idempotencyKey: crypto.randomUUID(),
      createdAt: existing.createdAt,
      status: "pending",
    };
  }
  return {
    ...existing,
    startedAt,
    note,
    noteEditedAt: fieldEditedAt.note ?? existing.noteEditedAt,
    idempotencyKey: crypto.randomUUID(),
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
      startedAt: edited.startedAt,
      note: edited.note,
      ...(edited.endedAt !== null && { endedAt: edited.endedAt }),
    };
    const fieldEditedAt: SessionFieldEditedAt = {
      startedAt: nowIso,
      note: nowIso,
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
  const changes: EditQueueRecord["changes"] = {
    startedAt: edited.startedAt,
    note: edited.note,
    ...(edited.endedAt !== null && { endedAt: edited.endedAt }),
  };
  const fieldEditedAt: SessionFieldEditedAt = {
    startedAt: nowIso,
    note: nowIso,
    ...(edited.endedAt !== null && { endedAt: nowIso }),
  };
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
