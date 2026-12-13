import {
  elapsedSec,
  type MessageKey,
  type Project,
  type Session,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import type { QueueFailure, QueueRecord } from "./types.ts";

export type UnsentItemView = {
  id: string;
  taskId: string;
  taskTitle: string;
  project: Project | null;
  startedAt: string;
  endedAt: string | null;
  note: string;
  reasonKey: MessageKey;
  canFix: boolean;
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

export function projectActiveSessions(
  serverActive: readonly SessionWithTask[],
  records: readonly QueueRecord[],
  tasksById: Map<string, Task>,
  nowMs: number,
): SessionWithTask[] {
  const map = new Map<string, SessionWithTask>(
    serverActive.map((session) => [session.id, { ...session }]),
  );
  for (const record of pendingRecords(records)) {
    if (record.kind === "start") {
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
      map.delete(record.sessionId);
    } else if (record.kind === "edit") {
      const existing = map.get(record.sessionId);
      if (existing === undefined) continue;
      if (record.changes.endedAt !== undefined) {
        map.delete(record.sessionId);
      } else {
        const startedAt = record.changes.startedAt ?? existing.startedAt;
        map.set(record.sessionId, {
          ...existing,
          startedAt,
          durationSec: elapsedSec(startedAt, nowMs),
          note: record.changes.note ?? existing.note,
        });
      }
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
  for (const record of pendingRecords(records)) {
    if (taskId !== undefined && record.taskId !== taskId) continue;
    if (record.kind === "start") {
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
      const existing = map.get(record.sessionId);
      if (existing === undefined) continue;
      const endedAt = maxIso(existing.startedAt, record.stoppedAt);
      map.set(record.sessionId, {
        ...existing,
        endedAt,
        durationSec: elapsedSec(existing.startedAt, Date.parse(endedAt)),
      });
    } else if (record.kind === "edit") {
      const existing = map.get(record.sessionId);
      if (existing === undefined) {
        const startedAt = record.changes.startedAt ?? record.baseStartedAt;
        const endedAt = record.changes.endedAt ?? record.baseEndedAt;
        if (!inRange(startedAt, fromMs, toMs)) continue;
        map.set(record.sessionId, {
          id: record.sessionId,
          taskId: record.taskId,
          startedAt,
          endedAt,
          durationSec: elapsedSec(startedAt, endedAt === null ? nowMs : Date.parse(endedAt)),
          note: record.changes.note ?? record.baseNote,
          runId: null,
          task: taskSummary(record, tasksById),
        });
      } else {
        const startedAt = record.changes.startedAt ?? existing.startedAt;
        const endedAt = record.changes.endedAt ?? existing.endedAt;
        map.set(record.sessionId, {
          ...existing,
          startedAt,
          endedAt,
          durationSec: elapsedSec(startedAt, endedAt === null ? nowMs : Date.parse(endedAt)),
          note: record.changes.note ?? existing.note,
        });
      }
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
  for (const record of pendingRecords(records)) {
    if (record.taskId !== taskId) continue;
    if (record.kind === "start") {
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
      const existing = map.get(record.sessionId);
      if (existing === undefined) continue;
      const endedAt = maxIso(existing.startedAt, record.stoppedAt);
      map.set(record.sessionId, {
        ...existing,
        endedAt,
        durationSec: elapsedSec(existing.startedAt, Date.parse(endedAt)),
      });
    } else if (record.kind === "edit") {
      const existing = map.get(record.sessionId);
      if (existing === undefined) continue;
      const startedAt = record.changes.startedAt ?? existing.startedAt;
      const endedAt = record.changes.endedAt ?? existing.endedAt;
      map.set(record.sessionId, {
        ...existing,
        startedAt,
        endedAt,
        durationSec: elapsedSec(startedAt, endedAt === null ? nowMs : Date.parse(endedAt)),
        note: record.changes.note ?? existing.note,
      });
    }
  }
  return [...map.values()].sort(compareSessionsDesc);
}

export function projectTask(
  serverTask: Task,
  serverSessions: readonly Session[],
  records: readonly QueueRecord[],
  nowMs: number,
): Task {
  const projected = projectTaskSessions(serverSessions, records, serverTask.id, nowMs);
  const serverById = new Map(serverSessions.map((session) => [session.id, session]));
  let deltaSec = 0;
  for (const session of projected) {
    const server = serverById.get(session.id);
    if (server === undefined) {
      deltaSec += session.durationSec;
    } else {
      const prevSec =
        server.endedAt === null ? elapsedSec(server.startedAt, nowMs) : server.durationSec;
      const nextSec =
        session.endedAt === null ? elapsedSec(session.startedAt, nowMs) : session.durationSec;
      deltaSec += nextSec - prevSec;
    }
  }
  const running = projected.find((session) => session.endedAt === null);
  const latestStart = projected[0]?.startedAt ?? serverTask.lastStartedAt;
  const lastStartedAt =
    serverTask.lastStartedAt === null
      ? latestStart
      : latestStart === null
        ? serverTask.lastStartedAt
        : maxIso(serverTask.lastStartedAt, latestStart);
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
): UnsentItemView {
  const task = tasksById.get(record.taskId);
  const projectId = task?.projectId ?? record.projectId;
  const project = projectId === null ? null : (projectsById.get(projectId) ?? null);
  const taskTitle = task?.title ?? record.taskTitle;
  const reasonKey = unsentErrorKey(record.failure);
  if (record.kind === "start") {
    return {
      id: record.id,
      taskId: record.taskId,
      taskTitle,
      project,
      startedAt: record.startedAt,
      endedAt: null,
      note: record.note,
      reasonKey,
      canFix: true,
      record,
    };
  }
  if (record.kind === "create") {
    return {
      id: record.id,
      taskId: record.taskId,
      taskTitle,
      project,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      note: record.note,
      reasonKey,
      canFix: true,
      record,
    };
  }
  if (record.kind === "stop") {
    return {
      id: record.id,
      taskId: record.taskId,
      taskTitle,
      project,
      startedAt: record.startedAt,
      endedAt: record.stoppedAt,
      note: record.note,
      reasonKey,
      canFix: true,
      record,
    };
  }
  return {
    id: record.id,
    taskId: record.taskId,
    taskTitle,
    project,
    startedAt: record.changes.startedAt ?? record.baseStartedAt,
    endedAt: record.changes.endedAt ?? record.baseEndedAt,
    note: record.changes.note ?? record.baseNote,
    reasonKey,
    canFix: true,
    record,
  };
}

export function unsentErrorKey(failure: QueueFailure | undefined): MessageKey {
  if (failure === undefined) return "unsent.error.failed";
  if (failure.code === "overlap") return "sessions.error.overlap";
  if (failure.code === "task_archived") return "unsent.error.taskArchived";
  if (failure.code === "not_found") return "unsent.error.notFound";
  if (failure.code === "too_many_running") return "unsent.error.tooManyRunning";
  if (failure.code === "already_running") return "unsent.error.alreadyRunning";
  if (failure.code === "validation_error") {
    if (failure.fields.includes("startedAt") || failure.fields.includes("endedAt")) {
      return "sessions.error.future";
    }
    return "unsent.error.validation";
  }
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
