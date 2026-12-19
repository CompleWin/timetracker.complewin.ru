import type { UpdateSessionBody } from "@stt/shared";
import { and, asc, desc, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { timeEntries, timerRuns, users } from "../db/schema.ts";
import { notFound, overlap, validationError, type FieldErrors } from "../http/errors.ts";
import { enqueueTasks } from "../sync/outbox.ts";
import { requireActiveTask } from "../tasks/tasks.ts";
import type { SessionWrite } from "../http/idempotency.ts";
import { mergeNeighbours, newEntry } from "./session-merge.ts";
import {
  liveEntries,
  ownEntry,
  requireEntry,
  stoppedAt,
  type TimeEntryRow,
} from "./time-entries.ts";

export type ManualSession = {
  startedAt: string;
  endedAt: string;
  note: string;
};

type SessionTimes = {
  startedAt: Date;
  endedAt: Date | null;
};

type TimeChanges = {
  startedAt?: Date;
  endedAt?: Date;
};

const IN_FUTURE = "Must not be later than now";
const NOT_AFTER_START = "Must be later than startedAt";

export async function addSession(
  write: SessionWrite,
  taskId: string,
  { note, ...interval }: ManualSession,
): Promise<TimeEntryRow> {
  const { db, userId, now, statements } = write;
  await requireActiveTask(db, userId, taskId);
  const times = { startedAt: new Date(interval.startedAt), endedAt: new Date(interval.endedAt) };
  ensureValidTimes(times, times, now);
  await ensureNoOverlap(db, userId, taskId, times);
  const row = { ...newEntry(userId, taskId, times.startedAt), ...times, note };
  statements.push(db.insert(timeEntries).values(row));
  return mergeNeighbours(write, row);
}

export async function updateSession(
  write: SessionWrite,
  id: string,
  { note, startedAt, endedAt, fieldEditedAt }: UpdateSessionBody,
): Promise<TimeEntryRow> {
  const { db, userId, now, statements } = write;
  const current = await requireEntry(db, userId, id);
  const startedAtStamp = fieldStamp(fieldEditedAt?.startedAt, now);
  const endedAtStamp = fieldStamp(fieldEditedAt?.endedAt, now);
  const noteStamp = fieldStamp(fieldEditedAt?.note, now);

  const nextStartedAt =
    startedAt !== undefined && winsLww(current.startedAtEditedAt, startedAtStamp)
      ? new Date(startedAt)
      : undefined;
  const nextEndedAt =
    endedAt !== undefined && winsLww(current.endedAtEditedAt, endedAtStamp)
      ? new Date(endedAt)
      : undefined;
  const nextNote =
    note !== undefined && winsLww(current.noteEditedAt, noteStamp) ? note : undefined;

  if (nextStartedAt === undefined && nextEndedAt === undefined && nextNote === undefined) {
    return current;
  }

  const changes: TimeChanges = { startedAt: nextStartedAt, endedAt: nextEndedAt };
  const times: SessionTimes = {
    startedAt: nextStartedAt ?? current.startedAt,
    endedAt: nextEndedAt ?? current.endedAt,
  };
  ensureValidTimes(times, changes, now);
  await ensureNoOverlap(db, userId, current.taskId, times, id);

  const saved = {
    ...(nextStartedAt !== undefined && {
      startedAt: nextStartedAt,
      startedAtEditedAt: startedAtStamp,
    }),
    ...(nextEndedAt !== undefined && {
      endedAt: nextEndedAt,
      endedAtEditedAt: endedAtStamp,
    }),
    ...(nextNote !== undefined && {
      note: nextNote,
      noteEditedAt: noteStamp,
    }),
  };
  const row = { ...current, ...saved };
  statements.push(db.update(timeEntries).set(saved).where(ownEntry(userId, id)));
  const runs = () =>
    db.select({ id: timerRuns.id }).from(timerRuns).where(eq(timerRuns.entryId, id));
  if (nextStartedAt !== undefined) {
    statements.push(
      db
        .update(timerRuns)
        .set({ startedAt: nextStartedAt })
        .where(eq(timerRuns.id, runs().orderBy(asc(timerRuns.seq)).limit(1))),
    );
  }
  if (nextEndedAt !== undefined) {
    statements.push(
      db
        .update(timerRuns)
        .set({ stoppedAt: nextEndedAt, endedAtEditedAt: endedAtStamp })
        .where(eq(timerRuns.id, runs().orderBy(desc(timerRuns.seq)).limit(1))),
    );
  }
  if (nextNote !== undefined) {
    statements.push(
      db.update(timerRuns).set({ note: "", noteEditedAt: null }).where(eq(timerRuns.entryId, id)),
      db
        .update(timerRuns)
        .set({ note: nextNote, noteEditedAt: noteStamp })
        .where(eq(timerRuns.id, runs().orderBy(desc(timerRuns.seq)).limit(1))),
    );
  }
  return nextStartedAt !== undefined || nextEndedAt !== undefined
    ? mergeNeighbours(write, row)
    : row;
}

export async function deleteSession(
  db: Database,
  userId: string,
  id: string,
  now: Date,
): Promise<void> {
  const [, rows] = await db.batch([
    db
      .update(users)
      .set({ timerRevision: sql`${users.timerRevision} + 1` })
      .where(eq(users.id, userId)),
    db
      .update(timeEntries)
      .set({ deletedAt: now, endedAt: sql`coalesce(${timeEntries.endedAt}, ${stoppedAt(now)})` })
      .where(ownEntry(userId, id))
      .returning({ taskId: timeEntries.taskId }),
  ]);
  const [row] = rows;
  if (row === undefined) throw notFound();
  await enqueueTasks(db, userId, [row.taskId], now);
}

function ensureValidTimes(times: SessionTimes, changes: TimeChanges, now: Date): void {
  const errors = timeErrors(times, changes, now);
  if (Object.keys(errors).length > 0) throw validationError(errors);
}

function timeErrors(
  { startedAt, endedAt }: SessionTimes,
  changes: TimeChanges,
  now: Date,
): FieldErrors {
  const errors: FieldErrors = {};
  if (isAfter(changes.startedAt, now)) errors.startedAt = IN_FUTURE;
  if (isAfter(changes.endedAt, now)) errors.endedAt = IN_FUTURE;
  else if (endedAt !== null && endedAt <= startedAt) errors.endedAt = NOT_AFTER_START;
  return errors;
}

export async function ensureNoOverlap(
  db: Database,
  userId: string,
  taskId: string,
  { startedAt, endedAt }: SessionTimes,
  exceptId?: string,
): Promise<void> {
  const [blocking] = await db
    .select({
      id: timeEntries.id,
      startedAt: timeEntries.startedAt,
      endedAt: timeEntries.endedAt,
      note: timeEntries.note,
    })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.userId, userId),
        eq(timeEntries.taskId, taskId),
        liveEntries,
        exceptId === undefined ? undefined : ne(timeEntries.id, exceptId),
        endedAt === null ? undefined : lt(timeEntries.startedAt, endedAt),
        or(isNull(timeEntries.endedAt), gt(timeEntries.endedAt, startedAt)),
      ),
    )
    .orderBy(asc(timeEntries.startedAt), asc(timeEntries.id))
    .limit(1);
  if (blocking !== undefined) {
    throw overlap(blocking.id, {
      attempted: { startedAt: startedAt.toISOString(), endedAt: endedAt?.toISOString() ?? null },
      conflictingSession: {
        startedAt: blocking.startedAt.toISOString(),
        endedAt: blocking.endedAt?.toISOString() ?? null,
        note: blocking.note,
      },
    });
  }
}

function isAfter(time: Date | undefined, now: Date): boolean {
  return time !== undefined && time > now;
}

function fieldStamp(iso: string | undefined, now: Date): Date {
  return iso === undefined ? now : new Date(iso);
}

function winsLww(current: Date | null, incoming: Date): boolean {
  return current === null || incoming.getTime() >= current.getTime();
}
