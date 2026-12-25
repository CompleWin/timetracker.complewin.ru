import {
  shiftDay,
  type Session,
  type SessionChange,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import type { QueueRecord, TaskDetailSnapshot, UserSnapshot } from "./types.ts";

export type Confirmation = { record: QueueRecord; change: SessionChange };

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
  const known = new Map(
    [
      ...(detail?.sessions ?? []),
      ...snapshot.activeSessions,
      ...(day?.todaySessions ?? []),
      ...(day?.weekSessions ?? []),
    ].map((item) => [item.id, item]),
  );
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
