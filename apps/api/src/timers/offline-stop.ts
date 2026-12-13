import type { Session, StopSessionBody } from "@stt/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { timeEntries, timerRuns } from "../db/schema.ts";
import { validationError } from "../http/errors.ts";
import { enqueueTasks } from "../sync/outbox.ts";
import { MERGE_GAP_MS, mergeNeighbours } from "./session-merge.ts";
import { ownEntry, requireEntry, toSession, type TimeEntryRow } from "./time-entries.ts";
import { sessionChanged } from "./timers.ts";

type TimerRunRow = typeof timerRuns.$inferSelect;

const IN_FUTURE = "Must not be later than now";

export async function stopSessionOffline(
  db: Database,
  userId: string,
  id: string,
  { stoppedAt, runId }: StopSessionBody,
  now: Date,
): Promise<Session> {
  const stoppedAtDate = new Date(stoppedAt);
  if (stoppedAtDate > now) throw validationError({ stoppedAt: IN_FUTURE });
  const entry = await requireEntry(db, userId, id);
  const runs = await listEntryRuns(db, entry.id);
  if (runs.length === 0) return stopWithoutRuns(db, entry, runId, stoppedAtDate, now);
  const targetIndex = findTargetRunIndex(runs, runId);
  if (targetIndex === -1) return toSession(entry, now);
  const targetRun = runs[targetIndex];
  if (targetRun === undefined) return toSession(entry, now);
  const isLastRun = targetIndex === runs.length - 1;
  if (isLastRun && entry.endedAtEditedAt !== null) return toSession(entry, now);

  const clampedStop = maxDate(targetRun.startedAt, stoppedAtDate);
  if (targetRun.stoppedAt === null && entry.endedAt === null && isLastRun) {
    return finishRunning(db, userId, entry, targetRun, clampedStop, now);
  }
  if (targetRun.stoppedAt !== null && clampedStop.getTime() >= targetRun.stoppedAt.getTime()) {
    return toSession(entry, now);
  }
  if (isLastRun) {
    return tightenStoppedEnd(db, userId, entry, targetRun, clampedStop, now);
  }
  return refineMergedRun(db, userId, entry, runs, targetIndex, clampedStop, now);
}

async function stopWithoutRuns(
  db: Database,
  entry: TimeEntryRow,
  runId: string | undefined,
  stoppedAtDate: Date,
  now: Date,
): Promise<Session> {
  if (runId !== undefined && entry.runId !== runId) return toSession(entry, now);
  if (entry.endedAtEditedAt !== null) return toSession(entry, now);
  const clampedStop = maxDate(entry.startedAt, stoppedAtDate);
  if (entry.endedAt !== null && clampedStop.getTime() >= entry.endedAt.getTime()) {
    return toSession(entry, now);
  }
  const [updated] = await db
    .update(timeEntries)
    .set({ endedAt: clampedStop })
    .where(ownEntry(entry.userId, entry.id))
    .returning();
  if (updated === undefined) return toSession(entry, now);
  const merged = entry.endedAt === null ? await mergeNeighbours(db, updated, now) : updated;
  return sessionChanged(db, merged, now);
}

async function finishRunning(
  db: Database,
  userId: string,
  entry: TimeEntryRow,
  targetRun: TimerRunRow,
  clampedStop: Date,
  now: Date,
): Promise<Session> {
  const [, updatedRows] = await db.batch([
    db.update(timerRuns).set({ stoppedAt: clampedStop }).where(eq(timerRuns.id, targetRun.id)),
    db
      .update(timeEntries)
      .set({ endedAt: clampedStop })
      .where(ownEntry(userId, entry.id))
      .returning(),
  ]);
  const updated = updatedRows[0] ?? entry;
  return sessionChanged(db, await mergeNeighbours(db, updated, now), now);
}

async function tightenStoppedEnd(
  db: Database,
  userId: string,
  entry: TimeEntryRow,
  targetRun: TimerRunRow,
  clampedStop: Date,
  now: Date,
): Promise<Session> {
  const [, updatedRows] = await db.batch([
    db.update(timerRuns).set({ stoppedAt: clampedStop }).where(eq(timerRuns.id, targetRun.id)),
    db
      .update(timeEntries)
      .set({ endedAt: clampedStop })
      .where(ownEntry(userId, entry.id))
      .returning(),
  ]);
  return sessionChanged(db, updatedRows[0] ?? entry, now);
}

async function refineMergedRun(
  db: Database,
  userId: string,
  entry: TimeEntryRow,
  runs: TimerRunRow[],
  targetIndex: number,
  clampedStop: Date,
  now: Date,
): Promise<Session> {
  const targetRun = runs[targetIndex];
  const nextRun = runs[targetIndex + 1];
  if (targetRun === undefined || nextRun === undefined) return toSession(entry, now);
  await db.update(timerRuns).set({ stoppedAt: clampedStop }).where(eq(timerRuns.id, targetRun.id));
  const gapMs = nextRun.startedAt.getTime() - clampedStop.getTime();
  if (gapMs <= MERGE_GAP_MS) return toSession(entry, now);

  const tailRuns = runs.slice(targetIndex + 1);
  const lastRun = tailRuns.at(-1);
  const secondId = crypto.randomUUID();
  const [firstRows] = await db.batch([
    db
      .update(timeEntries)
      .set({
        endedAt: clampedStop,
        runId: targetRun.id,
        remindedAt: null,
        endedAtEditedAt: null,
      })
      .where(ownEntry(userId, entry.id))
      .returning(),
    db.insert(timeEntries).values({
      id: secondId,
      userId,
      taskId: entry.taskId,
      startedAt: nextRun.startedAt,
      endedAt: entry.endedAt,
      note: "",
      runId: lastRun?.id ?? entry.runId,
      remindedAt: entry.remindedAt,
      endedAtEditedAt: entry.endedAtEditedAt,
    }),
    db
      .update(timerRuns)
      .set({ entryId: secondId })
      .where(
        and(
          eq(timerRuns.entryId, entry.id),
          inArray(
            timerRuns.id,
            tailRuns.map(({ id }) => id),
          ),
        ),
      ),
  ]);
  await enqueueTasks(db, userId, [entry.taskId], now);
  return toSession(firstRows[0] ?? entry, now);
}

function listEntryRuns(db: Database, entryId: string): Promise<TimerRunRow[]> {
  return db
    .select()
    .from(timerRuns)
    .where(eq(timerRuns.entryId, entryId))
    .orderBy(asc(timerRuns.seq), asc(timerRuns.startedAt));
}

function findTargetRunIndex(runs: TimerRunRow[], runId: string | undefined): number {
  if (runId === undefined) return runs.length - 1;
  return runs.findIndex((run) => run.id === runId);
}

function maxDate(left: Date, right: Date): Date {
  return left.getTime() >= right.getTime() ? left : right;
}
