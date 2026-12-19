import {
  MAX_RUNNING_TIMERS,
  type Session,
  type SessionPeriodQuery,
  type SessionWithTask,
  type TaskSessionsQuery,
} from "@stt/shared";
import { and, asc, count, desc, eq, gte, isNull, lt, type SQL } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { tasks, timeEntries, timerRuns } from "../db/schema.ts";
import { alreadyRunning, notRunning, tooManyRunning, validationError } from "../http/errors.ts";
import type { SessionWrite } from "../http/idempotency.ts";
import { enqueueTasks } from "../sync/outbox.ts";
import { requireActiveTask, requireTask } from "../tasks/tasks.ts";
import { ensureNoOverlap } from "./session-edits.ts";
import { newEntry, resumeRecentSession } from "./session-merge.ts";
import {
  entryIdWhere,
  liveEntries,
  ownEntry,
  requireEntry,
  stopRunningEntries,
  stopTaskEntries,
  toSession,
  type TimeEntryRow,
} from "./time-entries.ts";

export async function startTimer(
  write: SessionWrite,
  taskId: string,
  startedAt?: Date,
): Promise<TimeEntryRow> {
  const { db, userId, now, statements } = write;
  if (startedAt !== undefined && startedAt > now) {
    throw validationError({ startedAt: "Must not be later than now" });
  }
  const effectiveStart = startedAt ?? now;
  await requireActiveTask(db, userId, taskId);
  await ensureCanStart(db, userId, taskId);
  if (startedAt !== undefined) {
    await ensureNoOverlap(db, userId, taskId, { startedAt: effectiveStart, endedAt: null });
  }
  const runId = crypto.randomUUID();
  const resumed = await resumeRecentSession(write, taskId, effectiveStart, runId);
  if (resumed !== undefined) return resumed;
  const row = { ...newEntry(userId, taskId, effectiveStart), id: runId, runId };
  statements.push(
    db.insert(timeEntries).values(row),
    db
      .insert(timerRuns)
      .values({ id: runId, userId, taskId, entryId: row.id, startedAt: effectiveStart }),
  );
  return row;
}

export async function stopTaskTimer(
  db: Database,
  userId: string,
  taskId: string,
  now: Date,
): Promise<Session> {
  const [row] = await stopTaskEntries(db, userId, taskId, now);
  if (row !== undefined) return sessionChanged(db, row, now);
  await requireTask(db, userId, taskId);
  throw notRunning();
}

export async function stopSession(
  db: Database,
  userId: string,
  id: string,
  now: Date,
): Promise<Session> {
  const [row] = await stopRunningEntries(db, ownEntry(userId, id), now);
  if (row !== undefined) return sessionChanged(db, row, now);
  await requireEntry(db, userId, id);
  throw notRunning();
}

export async function stopRun(
  db: Database,
  userId: string,
  runId: string,
  now: Date,
): Promise<Session> {
  const running = and(eq(timeEntries.userId, userId), eq(timeEntries.runId, runId), liveEntries);
  const [row] = await stopRunningEntries(db, running, now);
  if (!row) throw notRunning();
  return sessionChanged(db, row, now);
}

export async function stopSessionById(
  { db, userId, now, statements }: SessionWrite,
  id: string,
  expectedRunId?: string,
): Promise<TimeEntryRow> {
  const row = await requireEntry(db, userId, id);
  if (row.endedAt !== null || (expectedRunId !== undefined && row.runId !== expectedRunId))
    throw notRunning();
  const endedAt = new Date(Math.max(now.getTime(), row.startedAt.getTime()));
  statements.push(
    db.update(timeEntries).set({ endedAt }).where(ownEntry(userId, id)),
    db
      .update(timerRuns)
      .set({ stoppedAt: endedAt })
      .where(and(eq(timerRuns.entryId, id), isNull(timerRuns.stoppedAt))),
  );
  return { ...row, endedAt };
}

export async function getSession(
  db: Database,
  userId: string,
  id: string,
  now: Date,
): Promise<Session> {
  return toSession(await requireEntry(db, userId, id), now);
}

export function listActiveSessions(
  db: Database,
  userId: string,
  now: Date,
): Promise<SessionWithTask[]> {
  return listSessionsWithTask(
    db,
    and(eq(timeEntries.userId, userId), isNull(timeEntries.endedAt)),
    now,
  );
}

export function listPeriodSessions(
  db: Database,
  userId: string,
  { from, to, taskId }: SessionPeriodQuery,
  now: Date,
): Promise<SessionWithTask[]> {
  const inPeriod = and(
    eq(timeEntries.userId, userId),
    liveEntries,
    gte(timeEntries.startedAt, new Date(from)),
    lt(timeEntries.startedAt, new Date(to)),
    taskId === undefined ? undefined : eq(timeEntries.taskId, taskId),
  );
  return listSessionsWithTask(db, inPeriod, now);
}

export async function listTaskSessions(
  db: Database,
  userId: string,
  taskId: string,
  { limit, before }: TaskSessionsQuery,
  now: Date,
): Promise<Session[]> {
  await requireTask(db, userId, taskId);
  const rows = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.taskId, taskId),
        liveEntries,
        before === undefined ? undefined : lt(timeEntries.startedAt, new Date(before)),
      ),
    )
    .orderBy(desc(timeEntries.startedAt), desc(timeEntries.id))
    .limit(limit);
  return rows.map((row) => toSession(row, now));
}

async function listSessionsWithTask(
  db: Database,
  condition: SQL | undefined,
  now: Date,
): Promise<SessionWithTask[]> {
  const rows = await db
    .select({
      entry: timeEntries,
      task: { id: tasks.id, title: tasks.title, projectId: tasks.projectId },
    })
    .from(timeEntries)
    .innerJoin(tasks, eq(tasks.id, timeEntries.taskId))
    .where(condition)
    .orderBy(asc(timeEntries.startedAt), asc(timeEntries.id));
  return rows.map(({ entry, task }) => ({ ...toSession(entry, now), task }));
}

export async function sessionChanged(db: Database, row: TimeEntryRow, now: Date): Promise<Session> {
  await enqueueTasks(db, row.userId, [row.taskId], now);
  return toSession(row, now);
}

async function ensureCanStart(db: Database, userId: string, taskId: string): Promise<void> {
  const [running] = await db
    .select({ count: count(), taskSessionId: entryIdWhere(eq(timeEntries.taskId, taskId)) })
    .from(timeEntries)
    .where(and(eq(timeEntries.userId, userId), isNull(timeEntries.endedAt)));
  if (running?.taskSessionId) throw alreadyRunning(running.taskSessionId);
  if ((running?.count ?? 0) >= MAX_RUNNING_TIMERS) throw tooManyRunning();
}
