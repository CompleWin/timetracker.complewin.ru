import {
  elapsedSec,
  shiftDay,
  type MessageKey,
  type Project,
  type Session,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import type {
  CreateQueueRecord,
  EditQueueRecord,
  QueueFailure,
  QueueRecord,
  StartQueueRecord,
  StopQueueRecord,
  UserSnapshot,
} from "./types.ts";

export type UnsentItemView = {
  id: string;
  taskId: string;
  taskTitle: string;
  project: Project | null;
  startedAt: string;
  endedAt: string | null;
  note: string;
  reasonKey: MessageKey;
  overlap: QueueFailure["overlap"];
  record: QueueRecord;
};

export function pendingRecords(records: readonly QueueRecord[]): QueueRecord[] {
  return records
    .filter((record) => record.status === "pending")
    .sort((left, right) => left.createdAt - right.createdAt);
}

export function failedRecords(records: readonly QueueRecord[]): QueueRecord[] {
  return records
    .filter((record) => record.status === "failed")
    .sort((left, right) => left.createdAt - right.createdAt);
}

function projectEdit(
  record: EditQueueRecord,
  sessionId: string,
  existing: Session | undefined,
  nowMs: number,
): Session {
  const startedAt = record.changes.startedAt ?? existing?.startedAt ?? record.baseStartedAt;
  const endedAt = record.resume
    ? null
    : (record.changes.endedAt ?? (existing ? existing.endedAt : record.baseEndedAt));
  return {
    id: sessionId,
    taskId: record.taskId,
    startedAt,
    endedAt,
    durationSec: elapsedSec(startedAt, endedAt === null ? nowMs : Date.parse(endedAt)),
    note: record.changes.note ?? existing?.note ?? record.baseNote,
    runId: record.resume ? null : (existing?.runId ?? null),
  };
}

function findCommittedServerSession(
  serverSessions: readonly Session[],
  record: StartQueueRecord | CreateQueueRecord,
): Session | undefined {
  if (!record.attempted) return undefined;
  const startMs = Date.parse(record.startedAt);
  if (record.kind === "start") {
    return serverSessions.find((session) => {
      if (session.taskId !== record.taskId) return false;
      if (session.endedAt === null) return true;
      return Date.parse(session.startedAt) <= startMs && Date.parse(session.endedAt) >= startMs;
    });
  }
  const endMs = Date.parse(record.endedAt);
  return serverSessions.find((session) => {
    if (session.taskId !== record.taskId) return false;
    const sessionStartMs = Date.parse(session.startedAt);
    const sessionEndMs =
      session.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(session.endedAt);
    return sessionStartMs <= startMs && sessionEndMs >= endMs;
  });
}

function matchesRun(stop: StopQueueRecord, session: Session): boolean {
  return stop.runId === null || stop.runId === session.runId;
}

export function projectActiveSessions(
  serverActive: readonly SessionWithTask[],
  records: readonly QueueRecord[],
  tasksById: Map<string, Task>,
  nowMs: number,
): SessionWithTask[] {
  const map = new Map<string, SessionWithTask>(
    serverActive.map((session) => [session.id, { ...session }]),
  );
  const localAliases = new Map<string, string>();
  for (const record of pendingRecords(records)) {
    if (record.kind === "start") {
      const matched = findCommittedServerSession(serverActive, record);
      if (matched !== undefined) {
        localAliases.set(record.localSessionId, matched.id);
        continue;
      }
      if (hasRunningForTask(map, record.taskId)) continue;
      map.set(record.localSessionId, {
        id: record.localSessionId,
        taskId: record.taskId,
        startedAt: record.startedAt,
        endedAt: null,
        durationSec: elapsedSec(record.startedAt, nowMs),
        note: record.note,
        runId: null,
        task: taskSummary(record, tasksById),
      });
    } else if (record.kind === "stop") {
      const sessionId = localAliases.get(record.sessionId) ?? record.sessionId;
      const current = map.get(sessionId);
      if (current && matchesRun(record, current)) map.delete(sessionId);
    } else if (record.kind === "edit") {
      for (const id of record.replaceSessionIds ?? []) map.delete(id);
      const sessionId = localAliases.get(record.sessionId) ?? record.sessionId;
      const existing = map.get(sessionId);
      if (!existing && !record.resume) continue;
      const edited = projectEdit(record, sessionId, existing, nowMs);
      if (edited.endedAt !== null) map.delete(sessionId);
      else
        map.set(sessionId, {
          ...edited,
          task: existing?.task ?? taskSummary(record, tasksById),
        });
    }
  }
  return [...map.values()].sort(compareSessionsAsc);
}

export function projectPeriodSessions(
  serverSessions: readonly SessionWithTask[],
  records: readonly QueueRecord[],
  tasksById: Map<string, Task>,
  fromMs: number,
  toMs: number,
  nowMs: number,
  taskId?: string,
): SessionWithTask[] {
  const map = new Map<string, SessionWithTask>(
    serverSessions.map((session) => [session.id, { ...session }]),
  );
  const localAliases = new Map<string, string>();
  for (const record of pendingRecords(records)) {
    if (taskId !== undefined && record.taskId !== taskId) continue;
    if (record.kind === "start") {
      const matched = findCommittedServerSession(serverSessions, record);
      if (matched !== undefined) {
        localAliases.set(record.localSessionId, matched.id);
        continue;
      }
      map.set(record.localSessionId, {
        id: record.localSessionId,
        taskId: record.taskId,
        startedAt: record.startedAt,
        endedAt: null,
        durationSec: elapsedSec(record.startedAt, nowMs),
        note: record.note,
        runId: null,
        task: taskSummary(record, tasksById),
      });
    } else if (record.kind === "create") {
      const matched = findCommittedServerSession(serverSessions, record);
      if (matched !== undefined) {
        localAliases.set(record.localSessionId, matched.id);
        continue;
      }
      map.set(record.localSessionId, {
        id: record.localSessionId,
        taskId: record.taskId,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        durationSec: elapsedSec(record.startedAt, Date.parse(record.endedAt)),
        note: record.note,
        runId: null,
        task: taskSummary(record, tasksById),
      });
    } else if (record.kind === "stop") {
      const sessionId = localAliases.get(record.sessionId) ?? record.sessionId;
      const existing = map.get(sessionId);
      if (existing === undefined || !matchesRun(record, existing)) continue;
      const endedAt = maxIso(existing.startedAt, record.stoppedAt);
      map.set(sessionId, {
        ...existing,
        endedAt,
        durationSec: elapsedSec(existing.startedAt, Date.parse(endedAt)),
      });
    } else if (record.kind === "edit") {
      for (const id of record.replaceSessionIds ?? []) map.delete(id);
      const sessionId = localAliases.get(record.sessionId) ?? record.sessionId;
      const existing = map.get(sessionId);
      const edited = projectEdit(record, sessionId, existing, nowMs);
      map.set(sessionId, {
        ...edited,
        task: existing?.task ?? taskSummary(record, tasksById),
      });
    }
  }
  return [...map.values()]
    .filter((session) => inRange(session.startedAt, fromMs, toMs))
    .sort(compareSessionsAsc);
}

export function projectTaskSessions(
  serverSessions: readonly Session[],
  records: readonly QueueRecord[],
  taskId: string,
  nowMs: number,
): Session[] {
  const map = new Map<string, Session>(
    serverSessions.map((session) => [session.id, { ...session }]),
  );
  const localAliases = new Map<string, string>();
  for (const record of pendingRecords(records)) {
    if (record.taskId !== taskId) continue;
    if (record.kind === "start") {
      const matched = findCommittedServerSession(serverSessions, record);
      if (matched !== undefined) {
        localAliases.set(record.localSessionId, matched.id);
        continue;
      }
      map.set(record.localSessionId, {
        id: record.localSessionId,
        taskId: record.taskId,
        startedAt: record.startedAt,
        endedAt: null,
        durationSec: elapsedSec(record.startedAt, nowMs),
        note: record.note,
        runId: null,
      });
    } else if (record.kind === "create") {
      const matched = findCommittedServerSession(serverSessions, record);
      if (matched !== undefined) {
        localAliases.set(record.localSessionId, matched.id);
        continue;
      }
      map.set(record.localSessionId, {
        id: record.localSessionId,
        taskId: record.taskId,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        durationSec: elapsedSec(record.startedAt, Date.parse(record.endedAt)),
        note: record.note,
        runId: null,
      });
    } else if (record.kind === "stop") {
      const sessionId = localAliases.get(record.sessionId) ?? record.sessionId;
      const existing = map.get(sessionId);
      if (existing === undefined || !matchesRun(record, existing)) continue;
      const endedAt = maxIso(existing.startedAt, record.stoppedAt);
      map.set(sessionId, {
        ...existing,
        endedAt,
        durationSec: elapsedSec(existing.startedAt, Date.parse(endedAt)),
      });
    } else if (record.kind === "edit") {
      for (const id of record.replaceSessionIds ?? []) map.delete(id);
      const sessionId = localAliases.get(record.sessionId) ?? record.sessionId;
      map.set(sessionId, projectEdit(record, sessionId, map.get(sessionId), nowMs));
    }
  }
  return [...map.values()].sort(compareSessionsDesc);
}

export function collectKnownSessions(
  snapshot: UserSnapshot | null,
  weekSessions: readonly SessionWithTask[],
  todaySessions: readonly SessionWithTask[],
  activeSessions: readonly SessionWithTask[],
  records: readonly QueueRecord[],
  tasksById: Map<string, Task>,
  nowMs: number,
): SessionWithTask[] {
  const sources: { updatedAt: number; sessions: readonly SessionWithTask[] }[] = [];
  const lastDay = snapshot?.lastDay ?? null;
  const dayUpdatedAt = lastDay?.updatedAt ?? snapshot?.updatedAt ?? 0;
  const overviewUpdatedAt = snapshot?.overviewUpdatedAt ?? snapshot?.updatedAt ?? 0;
  const todayRange =
    snapshot !== null && lastDay !== null
      ? shiftDay(
          new Date(dayUpdatedAt + snapshot.clockOffsetMs).toISOString(),
          snapshot.user.timezone,
          0,
        )
      : null;

  if (snapshot !== null) {
    for (const detail of Object.values(snapshot.taskDetails)) {
      const summary = {
        id: detail.task.id,
        title: detail.task.title,
        projectId: detail.task.projectId,
      };
      const detailMap = new Map<string, SessionWithTask>(
        detail.periodSessions.map((row) => [row.id, row]),
      );
      for (const row of detail.sessions) detailMap.set(row.id, { ...row, task: summary });
      const dayIsNewer = lastDay !== null && dayUpdatedAt > detail.updatedAt;
      const overviewIsNewer = overviewUpdatedAt > detail.updatedAt;
      const filtered = [...detailMap.values()].filter((row) => {
        if (overviewIsNewer && row.endedAt === null) return false;
        if (dayIsNewer && lastDay !== null) {
          const inWeek = row.startedAt >= lastDay.from && row.startedAt < lastDay.to;
          const inToday =
            todayRange !== null &&
            row.startedAt >= todayRange.from &&
            row.startedAt < todayRange.to;
          if (inWeek || inToday) return false;
        }
        return true;
      });
      sources.push({ updatedAt: detail.updatedAt, sessions: filtered });
    }
  }

  sources.push(
    { updatedAt: dayUpdatedAt, sessions: weekSessions },
    { updatedAt: dayUpdatedAt, sessions: todaySessions },
    { updatedAt: overviewUpdatedAt, sessions: activeSessions },
  );
  sources.sort((left, right) => left.updatedAt - right.updatedAt);

  const merged = new Map<string, SessionWithTask>();
  for (const source of sources) {
    for (const session of source.sessions) merged.set(session.id, session);
  }
  return projectPeriodSessions(
    [...merged.values()],
    records,
    tasksById,
    -Infinity,
    Infinity,
    nowMs,
  );
}

export function projectTask(
  serverTask: Task,
  serverSessions: readonly Session[],
  records: readonly QueueRecord[],
  nowMs: number,
): Task {
  const projected = projectTaskSessions(serverSessions, records, serverTask.id, nowMs);
  const total = (sessions: readonly Session[]) =>
    sessions.reduce((sum, item) => sum + item.durationSec, 0);
  const deltaSec = total(projected) - total(serverSessions);
  const running = projected.find((session) => session.endedAt === null);
  const latestStart = projected[0]?.startedAt ?? null;
  const lastStartedAt =
    serverTask.lastStartedAt &&
    !serverSessions.some((s) => s.startedAt === serverTask.lastStartedAt)
      ? latestStart === null
        ? serverTask.lastStartedAt
        : maxIso(serverTask.lastStartedAt, latestStart)
      : latestStart;
  return {
    ...serverTask,
    totalSec: Math.max(0, serverTask.totalSec + deltaSec),
    runningSessionId: running?.id ?? null,
    lastStartedAt,
  };
}

export function hasKnownOverlap(
  sessions: readonly Session[],
  taskId: string,
  startedAt: string,
  endedAt: string | null,
  exceptId?: string,
): boolean {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(endedAt);
  return sessions.some((session) => {
    if (session.taskId !== taskId || session.id === exceptId) return false;
    const otherStart = Date.parse(session.startedAt);
    const otherEnd =
      session.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(session.endedAt);
    return startMs < otherEnd && otherStart < endMs;
  });
}

export function toUnsentView(
  record: QueueRecord,
  tasksById: Map<string, Task>,
  projectsById: Map<string, Project>,
  sessionsById?: Map<string, Session>,
): UnsentItemView {
  const task = tasksById.get(record.taskId);
  const projectId = task?.projectId ?? record.projectId;
  const project = projectId === null ? null : (projectsById.get(projectId) ?? null);
  const taskTitle = task?.title ?? record.taskTitle;
  const common = {
    id: record.id,
    taskId: record.taskId,
    taskTitle,
    project,
    reasonKey: unsentErrorKey(record),
    overlap: record.failure?.overlap,
    record,
  };
  if (record.kind === "start") {
    return {
      ...common,
      startedAt: record.startedAt,
      endedAt: null,
      note: record.note,
    };
  }
  if (record.kind === "create") {
    return {
      ...common,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      note: record.note,
    };
  }
  if (record.kind === "stop") {
    return {
      ...common,
      startedAt: record.startedAt,
      endedAt: record.stoppedAt,
      note: record.note,
    };
  }
  const attempted = record.failure?.overlap?.attempted;
  const serverSession = sessionsById?.get(record.sessionId);
  const base = serverSession ?? attempted;
  return {
    ...common,
    startedAt: record.changes.startedAt ?? base?.startedAt ?? record.baseStartedAt,
    endedAt: record.resume
      ? null
      : (record.changes.endedAt ?? (base ? base.endedAt : record.baseEndedAt)),
    note: record.changes.note ?? serverSession?.note ?? record.baseNote,
  };
}

function unsentErrorKey(record: QueueRecord): MessageKey {
  const { failure } = record;
  if (failure === undefined) return "unsent.error.failed";
  if (failure.code === "overlap") return "sessions.error.overlap";
  if (failure.code === "task_archived") return "unsent.error.taskArchived";
  if (failure.code === "not_found")
    return record.kind === "start" || record.kind === "create"
      ? "unsent.error.taskDeleted"
      : "unsent.error.notFound";
  if (failure.code === "too_many_running") return "unsent.error.tooManyRunning";
  if (failure.code === "already_running") return "unsent.error.alreadyRunning";
  if (failure.code === "validation_error") return "unsent.error.validation";
  return "unsent.error.failed";
}

function taskSummary(record: QueueRecord, tasksById: Map<string, Task>) {
  const task = tasksById.get(record.taskId);
  return {
    id: record.taskId,
    title: task?.title ?? record.taskTitle,
    projectId: task?.projectId ?? record.projectId,
  };
}

function hasRunningForTask(map: Map<string, SessionWithTask>, taskId: string): boolean {
  for (const session of map.values()) {
    if (session.taskId === taskId && session.endedAt === null) return true;
  }
  return false;
}

function inRange(iso: string, fromMs: number, toMs: number): boolean {
  const atMs = Date.parse(iso);
  return fromMs <= atMs && atMs < toMs;
}

function maxIso(left: string, right: string): string {
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function compareSessionsAsc(left: Session, right: Session): number {
  const diff = Date.parse(left.startedAt) - Date.parse(right.startedAt);
  return diff !== 0 ? diff : left.id.localeCompare(right.id);
}

function compareSessionsDesc(left: Session, right: Session): number {
  const diff = Date.parse(right.startedAt) - Date.parse(left.startedAt);
  return diff !== 0 ? diff : right.id.localeCompare(left.id);
}
