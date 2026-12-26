import { bindSession, isApiError, verifySession } from "../api.ts";
import {
  dependentIds,
  resolvedRecord,
  restoreTask,
  type Resolution,
} from "../offline/resolution.ts";
import { applyLocalEdit, endedAfterStart } from "../offline/local-edit.ts";
import {
  applyConfirmation,
  reconcileTaskDetail,
  refreshHomeFromTask,
  refreshTaskDetailsFromDay,
  refreshTaskDetailsFromOverview,
  type Confirmation,
} from "../offline/confirmation.ts";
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
import { computed, onScopeDispose, ref, shallowRef } from "vue";
import { isOnline, markOnline, onReconnect } from "../connection.ts";
import {
  changeQueue,
  confirmSnapshot,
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
  collectKnownSessions,
  failedRecords,
  pendingRecords,
  toUnsentView,
  type UnsentItemView,
} from "../offline/projection.ts";
import { broadcastQueueChange, listenQueueChanges, runQueueSync } from "../offline/sync.ts";
import {
  changesTaskTimeline,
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
  let stopReconnectListener: (() => void) | undefined;
  let stopQueueListener: (() => void) | undefined;

  onScopeDispose(() => {
    clearRetryTimer();
    stopReconnectListener?.();
    stopQueueListener?.();
    stopReconnectListener = undefined;
    stopQueueListener = undefined;
    listenersAttached = false;
  });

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

  const sessionsById = computed(() => {
    const snap = snapshot.value;
    const map = new Map<string, Session>();
    if (snap === null) return map;
    const sources: { updatedAt: number; sessions: readonly Session[] }[] = [];
    for (const detail of Object.values(snap.taskDetails)) {
      sources.push({ updatedAt: detail.updatedAt, sessions: detail.sessions });
    }
    if (snap.lastDay !== null) {
      const dayAt = snap.lastDay.updatedAt ?? snap.updatedAt;
      sources.push(
        { updatedAt: dayAt, sessions: snap.lastDay.weekSessions },
        { updatedAt: dayAt, sessions: snap.lastDay.todaySessions },
      );
    }
    sources.push({
      updatedAt: snap.overviewUpdatedAt ?? snap.updatedAt,
      sessions: snap.activeSessions,
    });
    sources.sort((left, right) => left.updatedAt - right.updatedAt);
    for (const source of sources) {
      for (const session of source.sessions) map.set(session.id, session);
    }
    return map;
  });

  const unsentItems = computed<UnsentItemView[]>(() =>
    failed.value.map((record) =>
      toUnsentView(record, tasksById.value, projectsById.value, sessionsById.value),
    ),
  );

  function ensureListeners(): void {
    if (listenersAttached) return;
    listenersAttached = true;
    stopReconnectListener = onReconnect(() => {
      retryAttempt = 0;
      void resumeQueue();
    });
    stopQueueListener = listenQueueChanges((changedUserId, source) => {
      if (source === "account") {
        if (ownerUserId.value !== null) void checkOwner();
        return;
      }
      if (changedUserId !== ownerUserId.value) return;
      if (source === "server" && navigator.onLine) markOnline();
      void reloadQueueFromDb(source === "server").then(() => {
        if (changedUserId !== ownerUserId.value) return;
        syncVersion.value += 1;
        if (isOnline.value) void resumeQueue();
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
      resetOwner(true);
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
    try {
      await writeLastUserId(user.id);
    } catch {
      if (ownerUserId.value === user.id) reportStorageError();
    }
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
      let failed = false;
      try {
        await forgetLastUser(userId);
      } catch {
        failed = true;
      }
      broadcastQueueChange(userId, "account");
      if (failed) reportStorageError();
    }
  }

  async function clearOnDeleteAccount(userId: string): Promise<void> {
    await hideOnLogout();
    try {
      await deleteUserData(userId);
    } catch {
      reportStorageError();
    }
  }

  function pauseForUnauthorized(userId = ownerUserId.value): void {
    resetOwner(true);
    if (userId !== null) {
      void forgetLastUser(userId)
        .catch(() => reportStorageError())
        .finally(() => broadcastQueueChange(userId, "account"));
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
    const updatedAt = Date.now();
    const next: UserSnapshot = {
      ...base,
      user,
      clockOffsetMs: getClockOffsetMs(),
      projects,
      tasks,
      activeSessions,
      taskDetails: refreshTaskDetailsFromOverview(base, projects, tasks, activeSessions, updatedAt),
      overviewUpdatedAt: updatedAt,
      updatedAt,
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
    const updatedAt = Date.now();
    const lastDay: HomeDaySnapshot = {
      day,
      isPast,
      from,
      to,
      weekSessions,
      todaySessions,
      hiddenGaps,
      updatedAt,
    };
    const next: UserSnapshot = {
      ...base,
      user,
      clockOffsetMs: getClockOffsetMs(),
      lastDay,
      taskDetails: refreshTaskDetailsFromDay(base, lastDay),
      updatedAt,
    };
    snapshot.value = next;
    void writeSnapshot(next).catch(() => undefined);
  }

  async function confirmDirectChange(confirmation: Confirmation): Promise<void> {
    const userId = ownerUserId.value;
    if (userId === null) return;
    await serializedWrite(async () => {
      if (ownerUserId.value !== userId) return;
      try {
        const updated = await confirmSnapshot(userId, confirmation);
        if (ownerUserId.value !== userId) return;
        if (updated !== null) {
          snapshot.value = updated;
        } else if (snapshot.value !== null) {
          snapshot.value = applyConfirmation(snapshot.value, confirmation);
        }
        broadcastQueueChange(userId, "server");
      } catch {
        if (ownerUserId.value === userId && snapshot.value !== null) {
          snapshot.value = applyConfirmation(snapshot.value, confirmation);
        }
      }
    });
  }

  function taskDetailFor(taskId: string): TaskDetailSnapshot | undefined {
    return reconcileTaskDetail(snapshot.value, taskId);
  }

  function knownSessions(
    weekSessions: readonly SessionWithTask[],
    todaySessions: readonly SessionWithTask[],
    activeSessions: readonly SessionWithTask[],
    tasksMap: Map<string, Task>,
    nowMs: number,
  ): SessionWithTask[] {
    return collectKnownSessions(
      snapshot.value,
      weekSessions,
      todaySessions,
      activeSessions,
      records.value,
      tasksMap,
      nowMs,
    );
  }

  function saveTaskDetail(
    user: User,
    task: Task,
    project: Project | null,
    sessions: Session[],
    periodSessions: SessionWithTask[],
    period: { from: string; to: string },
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
      ...refreshHomeFromTask(base, detail, period),
      user,
      clockOffsetMs: getClockOffsetMs(),
      taskDetails: { ...base.taskDetails, [task.id]: detail },
      updatedAt: detail.updatedAt,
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

  function hasPendingSessionChange(taskId?: string, sessionId?: string): boolean {
    return pending.value.some(
      (record) =>
        (record.taskId === taskId && changesTaskTimeline(record)) ||
        ((record.kind === "edit" || record.kind === "stop") && record.sessionId === sessionId),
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
    sent?: { idempotencyKey: string; retryAt: number; attempted: boolean },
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
        attempted: sent?.attempted ?? false,
        retryAt: sent?.retryAt,
        createdAt: nextTimestamp(records.value.at(-1)?.createdAt),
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
            if (local && local.status === "failed") {
              const finished = applyLocalEdit(
                local,
                { endedAt: endedAfterStart(local.startedAt, stoppedAt) },
                {},
              );
              const createdAt = hasLaterTaskTimelineChange(all, local)
                ? nextTimestamp(all.at(-1)?.createdAt)
                : finished.createdAt;
              const terminal =
                local.failure?.code === "task_archived" || local.failure?.code === "not_found";
              put.push(
                terminal
                  ? {
                      ...finished,
                      createdAt,
                      status: "failed",
                      attempted: false,
                      failure: local.failure,
                    }
                  : {
                      ...finished,
                      createdAt,
                      status: "pending",
                      attempted: false,
                      retryAt: undefined,
                      failure: undefined,
                    },
              );
              continue;
            }
            if (local && !local.attempted) {
              const finished = applyLocalEdit(
                local,
                { endedAt: endedAfterStart(local.startedAt, stoppedAt) },
                {},
              );
              const createdAt = hasLaterTaskTimelineChange(all, local)
                ? nextTimestamp(all.at(-1)?.createdAt)
                : finished.createdAt;
              put.push({ ...finished, createdAt });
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
        createdAt: nextTimestamp(records.value.at(-1)?.createdAt),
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
          const timeChanged = changes.startedAt !== undefined || changes.endedAt !== undefined;
          if (local && local.status === "failed") {
            const updated = applyLocalEdit(local, changes, fieldEditedAt);
            const createdAt =
              timeChanged && hasLaterTaskTimelineChange(all, local)
                ? nextTimestamp(all.at(-1)?.createdAt)
                : updated.createdAt;
            const terminal =
              local.failure?.code === "task_archived" || local.failure?.code === "not_found";
            return {
              result: undefined,
              put: [
                timeChanged && !terminal
                  ? {
                      ...updated,
                      createdAt,
                      status: "pending",
                      attempted: false,
                      retryAt: undefined,
                      failure: undefined,
                    }
                  : {
                      ...updated,
                      createdAt,
                      status: "failed",
                      attempted: false,
                      failure: local.failure,
                    },
              ],
            };
          }
          if (local && !local.attempted) {
            const updated = applyLocalEdit(local, changes, fieldEditedAt);
            const createdAt =
              timeChanged && hasLaterTaskTimelineChange(all, local)
                ? nextTimestamp(all.at(-1)?.createdAt)
                : updated.createdAt;
            return { result: undefined, put: [{ ...updated, createdAt }] };
          }
          const sessionId = link?.id ?? session.id;
          // An intervening interval change may prevent a merge with a neighbouring session.
          const previous = all.findLast((item) => item.taskId === task.id);
          if (
            retryAt === undefined &&
            previous?.kind === "edit" &&
            previous.sessionId === sessionId &&
            !previous.attempted &&
            previous.status === "pending"
          ) {
            const timeChanged = changes.startedAt !== undefined || changes.endedAt !== undefined;
            const merged: EditQueueRecord = {
              ...previous,
              replaceSessionIds: timeChanged ? undefined : previous.replaceSessionIds,
              resume: changes.endedAt !== undefined ? false : previous.resume,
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

  async function resolveFailedRecord(item: UnsentItemView, action: Resolution): Promise<void> {
    const userId = requireUserId();
    if (item.record.userId !== userId) return;
    let missing = false;
    if (action.kind === "restore") {
      try {
        await restoreTask(item.taskId);
      } catch (error) {
        if (!isApiError(error, "not_found")) throw error;
        missing = true;
      }
    }
    await serializedWrite(async () => {
      if (ownerUserId.value !== userId) return;
      await changeQueue(userId, (all) => {
        const current = all.find(
          (record) =>
            record.id === item.id &&
            record.status === "failed" &&
            record.idempotencyKey === item.record.idempotencyKey,
        );
        if (!current) return { result: undefined };
        if (missing)
          return {
            result: undefined,
            put: [{ ...current, failure: { code: "not_found", fields: [] } }],
          };
        const remove = dependentIds(all, current);
        if (action.kind === "discard") return { result: undefined, remove };
        const updated = resolvedRecord(item, action, new Date(serverNowMs()).toISOString());
        return { result: undefined, remove, put: [updated] };
      });
      await queueUpdated(userId);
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
    let deferFlush = false;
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
        deferFlush = true;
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
        deferFlush = true;
        reportStorageError();
        temporaryError.value = true;
        scheduleRetry(backoffMs(retryAttempt++));
      }
    } finally {
      syncing.value = false;
      flushRunning = false;
      if (flushQueued) {
        flushQueued = false;
        if (!deferFlush && isOnline.value) void flushQueue();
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
    confirmDirectChange,
    taskDetailFor,
    knownSessions,
    setLiveNote,
    hasPendingSessionChange,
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
    resolveFailedRecord,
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

function hasLaterTaskTimelineChange(
  all: readonly QueueRecord[],
  local: StartQueueRecord | CreateQueueRecord,
): boolean {
  return all.some(
    (item) =>
      item.id !== local.id &&
      item.taskId === local.taskId &&
      item.createdAt > local.createdAt &&
      changesTaskTimeline(item),
  );
}

function backoffMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * 2 ** Math.min(attempt, 5));
}
