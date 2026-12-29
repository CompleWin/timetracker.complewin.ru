import {
  shiftDay,
  type Project,
  type Session,
  type SessionChange,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import type { HomeDaySnapshot, QueueRecord, TaskDetailSnapshot, UserSnapshot } from "./types.ts";

export type ConfirmedRecord = {
  kind: QueueRecord["kind"];
  taskTitle: string;
  projectId: string | null;
  idempotencyKey: string;
  sessionId?: string;
  startedAt?: string;
};

export type Confirmation = { record: ConfirmedRecord; change: SessionChange };

function stripTask(session: SessionWithTask): Session {
  return {
    id: session.id,
    taskId: session.taskId,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    durationSec: session.durationSec,
    note: session.note,
    runId: session.runId,
  };
}

function byStartAsc(a: Session, b: Session): number {
  const diff = Date.parse(a.startedAt) - Date.parse(b.startedAt);
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

function byStartDesc(a: Session, b: Session): number {
  return byStartAsc(b, a);
}

export function refreshTaskDetailsFromOverview(
  snapshot: UserSnapshot,
  projects: readonly Project[],
  tasks: readonly Task[],
  activeSessions: readonly SessionWithTask[],
  updatedAt: number,
): Record<string, TaskDetailSnapshot> {
  const entries = Object.entries(snapshot.taskDetails);
  if (entries.length === 0) return snapshot.taskDetails;
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const projectsById = new Map(projects.map((project) => [project.id, project]));
  const activeByTask = new Map(activeSessions.map((session) => [session.taskId, session]));
  const next: Record<string, TaskDetailSnapshot> = {};

  for (const [taskId, detail] of entries) {
    if (updatedAt < detail.updatedAt) {
      next[taskId] = detail;
      continue;
    }
    const freshTask = tasksById.get(taskId);
    const running = activeByTask.get(taskId);
    const nextTask =
      freshTask ??
      (running === undefined && detail.task.runningSessionId !== null
        ? { ...detail.task, runningSessionId: null }
        : detail.task);
    const nextProject =
      freshTask !== undefined
        ? freshTask.projectId === null
          ? null
          : (projectsById.get(freshTask.projectId) ?? detail.project)
        : detail.project;

    const keptSessions = detail.sessions.filter(
      (row) => row.endedAt !== null && row.id !== running?.id,
    );
    const keptPeriod = detail.periodSessions.filter(
      (row) => row.endedAt !== null && row.id !== running?.id,
    );
    if (running !== undefined) {
      keptSessions.push(stripTask(running));
      keptPeriod.push(running);
    }
    next[taskId] = {
      ...detail,
      task: nextTask,
      project: nextProject,
      sessions: keptSessions.sort(byStartDesc),
      periodSessions: keptPeriod.sort(byStartAsc),
    };
  }
  return next;
}

export function refreshTaskDetailsFromDay(
  snapshot: UserSnapshot,
  lastDay: HomeDaySnapshot,
): Record<string, TaskDetailSnapshot> {
  const entries = Object.entries(snapshot.taskDetails);
  if (entries.length === 0) return snapshot.taskDetails;
  const dayUpdatedAt = lastDay.updatedAt ?? snapshot.updatedAt;
  const today = shiftDay(
    new Date(dayUpdatedAt + snapshot.clockOffsetMs).toISOString(),
    snapshot.user.timezone,
    0,
  );
  const overviewNewer =
    snapshot.overviewUpdatedAt !== undefined && snapshot.overviewUpdatedAt > dayUpdatedAt;
  const activeIds = new Set(snapshot.activeSessions.map((row) => row.id));
  const byTask = new Map<string, Map<string, SessionWithTask>>();
  for (const row of [...lastDay.weekSessions, ...lastDay.todaySessions]) {
    if (overviewNewer && row.endedAt === null && !activeIds.has(row.id)) continue;
    let map = byTask.get(row.taskId);
    if (map === undefined) {
      map = new Map();
      byTask.set(row.taskId, map);
    }
    map.set(row.id, row);
  }
  const inCoveredRange = (startedAt: string) =>
    (startedAt >= lastDay.from && startedAt < lastDay.to) ||
    (startedAt >= today.from && startedAt < today.to);

  const next: Record<string, TaskDetailSnapshot> = {};
  for (const [taskId, detail] of entries) {
    if (dayUpdatedAt < detail.updatedAt) {
      next[taskId] = detail;
      continue;
    }
    const fresh = byTask.get(taskId) ?? new Map<string, SessionWithTask>();
    const sessions = [
      ...detail.sessions.filter((row) => !fresh.has(row.id) && !inCoveredRange(row.startedAt)),
      ...[...fresh.values()].map(stripTask),
    ].sort(byStartDesc);
    const periodSessions = [
      ...detail.periodSessions.filter(
        (row) => !fresh.has(row.id) && !inCoveredRange(row.startedAt),
      ),
      ...fresh.values(),
    ].sort(byStartAsc);
    const running = sessions.find((row) => row.endedAt === null);
    const stoppedCurrent =
      detail.task.runningSessionId !== null &&
      fresh.get(detail.task.runningSessionId)?.endedAt !== null &&
      running === undefined;
    next[taskId] = {
      ...detail,
      task: stoppedCurrent ? { ...detail.task, runningSessionId: null } : detail.task,
      sessions,
      periodSessions,
    };
  }
  return next;
}

export function reconcileTaskDetail(
  snapshot: UserSnapshot | null,
  taskId: string,
): TaskDetailSnapshot | undefined {
  if (snapshot === null) return undefined;
  const current = snapshot.taskDetails[taskId];
  if (current === undefined) return undefined;
  let reconciled = snapshot;
  if (reconciled.lastDay !== null) {
    const dayAt = reconciled.lastDay.updatedAt ?? reconciled.updatedAt;
    if (dayAt > current.updatedAt) {
      reconciled = {
        ...reconciled,
        taskDetails: refreshTaskDetailsFromDay(reconciled, reconciled.lastDay),
      };
    }
  }
  const overviewAt = reconciled.overviewUpdatedAt ?? reconciled.updatedAt;
  if (overviewAt > current.updatedAt) {
    reconciled = {
      ...reconciled,
      taskDetails: refreshTaskDetailsFromOverview(
        reconciled,
        reconciled.projects,
        reconciled.tasks,
        reconciled.activeSessions,
        overviewAt,
      ),
    };
  }
  return reconciled.taskDetails[taskId];
}

export function refreshHomeFromTask(
  snapshot: UserSnapshot,
  { task, sessions, periodSessions, updatedAt }: TaskDetailSnapshot,
  period: { from: string; to: string },
) {
  const summary = { id: task.id, title: task.title, projectId: task.projectId };
  const byTime = (a: Session, b: Session) => Date.parse(a.startedAt) - Date.parse(b.startedAt);
  const activeSessions = snapshot.activeSessions.filter((row) => row.taskId !== task.id);
  const running = sessions.find((row) => row.endedAt === null);
  if (running) activeSessions.push({ ...running, task: summary });

  const day = snapshot.lastDay;
  const today = shiftDay(
    new Date(updatedAt + snapshot.clockOffsetMs).toISOString(),
    snapshot.user.timezone,
    0,
  );
  // The task journal is paginated. Only the requested period is complete.
  const latest = new Map(periodSessions.map((row) => [row.id, row]));
  for (const row of sessions) latest.set(row.id, { ...row, task: summary });
  function refresh(rows: SessionWithTask[], from: string, to: string) {
    const keep = rows.filter(
      (row) =>
        row.taskId !== task.id ||
        (!latest.has(row.id) &&
          row.endedAt !== null &&
          (row.startedAt < period.from || row.startedAt >= period.to)),
    );
    const current = [...latest.values()].filter(
      (row) => row.startedAt >= from && row.startedAt < to,
    );
    return [...keep, ...current].sort(byTime);
  }
  return {
    tasks: snapshot.tasks.map((item) => (item.id === task.id ? task : item)),
    activeSessions: activeSessions.sort(byTime),
    lastDay: day && {
      ...day,
      weekSessions: refresh(day.weekSessions, day.from, day.to),
      todaySessions: refresh(day.todaySessions, today.from, today.to),
    },
  };
}

export function applyConfirmation(
  snapshot: UserSnapshot,
  { record, change }: Confirmation,
): UserSnapshot {
  const { session, mergedSessionIds = [], splitSession } = change;
  const taskId = session.taskId;
  const detail = snapshot.taskDetails[taskId];
  const task = snapshot.tasks.find((item) => item.id === taskId) ?? detail?.task;
  const summary = {
    id: taskId,
    title: task?.title ?? record.taskTitle,
    projectId: task ? task.projectId : record.projectId,
  };
  const replaced = new Set([session.id, ...mergedSessionIds]);
  if (
    (record.kind === "stop" || record.kind === "edit") &&
    record.sessionId !== undefined &&
    record.sessionId !== session.id &&
    (record.kind === "edit" ||
      record.startedAt === undefined ||
      Date.parse(session.startedAt) <= Date.parse(record.startedAt))
  ) {
    replaced.add(record.sessionId);
  }
  const updates = splitSession ? [session, splitSession] : [session];
  const rows = updates.map((item) => ({ ...item, task: summary }));
  const byTime = (a: Session, b: Session) => Date.parse(a.startedAt) - Date.parse(b.startedAt);
  const replace = (sessions: SessionWithTask[]) =>
    [...sessions.filter((item) => !replaced.has(item.id)), ...rows].sort(byTime);
  const period = (sessions: SessionWithTask[], from: string, to: string) =>
    replace(sessions).filter((item) => item.startedAt >= from && item.startedAt < to);
  const activeSessions = replace(snapshot.activeSessions).filter((item) => item.endedAt === null);
  const runningSessionId = activeSessions.find((item) => item.taskId === taskId)?.id ?? null;
  function updateTask(base: Task, previous: Session[]): Task {
    const knownBefore = previous.some((item) => replaced.has(item.id));
    const before = previous.reduce(
      (total, item) => total + (replaced.has(item.id) ? item.durationSec : 0),
      0,
    );
    const after = updates.reduce((total, item) => total + item.durationSec, 0);
    const delta = record.kind === "edit" && !knownBefore ? 0 : after - before;
    const latest = (splitSession ?? session).startedAt;
    return {
      ...base,
      runningSessionId,
      totalSec: Math.max(0, base.totalSec + delta),
      lastStartedAt:
        base.lastStartedAt && base.lastStartedAt > latest ? base.lastStartedAt : latest,
    };
  }
  const day = snapshot.lastDay;
  const today = shiftDay(
    new Date(Date.now() + snapshot.clockOffsetMs).toISOString(),
    snapshot.user.timezone,
    0,
  );
  const dayAt = day?.updatedAt ?? snapshot.updatedAt;
  const overviewAt = snapshot.overviewUpdatedAt ?? snapshot.updatedAt;
  const sources: { updatedAt: number; sessions: readonly Session[] }[] = [];
  if (detail) sources.push({ updatedAt: detail.updatedAt, sessions: detail.sessions });
  if (day) {
    sources.push(
      { updatedAt: dayAt, sessions: day.weekSessions },
      { updatedAt: dayAt, sessions: day.todaySessions },
    );
  }
  sources.push({ updatedAt: overviewAt, sessions: snapshot.activeSessions });
  sources.sort((left, right) => left.updatedAt - right.updatedAt);
  const known = new Map<string, Session>();
  for (const source of sources) {
    for (const item of source.sessions) known.set(item.id, item);
  }
  const updatedAt = Date.now();
  const next = {
    ...snapshot,
    lastConfirmation: record.idempotencyKey,
    updatedAt,
    overviewUpdatedAt: updatedAt,
    activeSessions,
    tasks: snapshot.tasks.map((item) =>
      item.id === taskId ? updateTask(item, [...known.values()]) : item,
    ),
    lastDay: day && {
      ...day,
      updatedAt,
      weekSessions: period(day.weekSessions, day.from, day.to),
      todaySessions: period(day.todaySessions, today.from, today.to),
    },
  };
  if (detail) {
    next.taskDetails = {
      ...snapshot.taskDetails,
      [taskId]: {
        ...detail,
        task: updateTask(detail.task, detail.sessions),
        sessions: [...detail.sessions.filter((item) => !replaced.has(item.id)), ...updates].sort(
          (a, b) => byTime(b, a),
        ),
        periodSessions: replace(detail.periodSessions),
        updatedAt: next.updatedAt,
      },
    };
  }
  return next;
}
