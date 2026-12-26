import type { StopSessionBody } from "@stt/shared";
import { and, asc, eq, gt } from "drizzle-orm";
import { timeEntries, timerRuns } from "../db/schema.ts";
import { validationError } from "../http/errors.ts";
import type { SessionWrite } from "../http/idempotency.ts";
import {
  latestDate,
  MERGE_GAP_MS,
  mergedNote,
  mergeNeighbours,
  newEntry,
} from "./session-merge.ts";
import { ownEntry, requireEntry, type TimeEntryRow } from "./time-entries.ts";

type TimerRunRow = typeof timerRuns.$inferSelect;

export async function stopSessionOffline(
  write: SessionWrite,
  id: string,
  { stoppedAt, runId }: StopSessionBody,
): Promise<TimeEntryRow> {
  const { db, userId, now, statements } = write;
  const stop = new Date(stoppedAt);
  if (stop > now) throw validationError({ stoppedAt: "Must not be later than now" });
  const entry = await entryForRun(write, id, runId);
  const runs = await db
    .select()
    .from(timerRuns)
    .where(and(eq(timerRuns.userId, userId), eq(timerRuns.entryId, entry.id)))
    .orderBy(asc(timerRuns.seq), asc(timerRuns.startedAt));
  const index = runId === undefined ? runs.length - 1 : runs.findIndex((run) => run.id === runId);
  const target = runs[index];
  const last = index === runs.length - 1;
  if (target === undefined && (runId !== undefined || runs.length !== 0 || entry.endedAt !== null))
    return entry;
  if (
    target?.manual ||
    target?.endedAtEditedAt ||
    (target === undefined && entry.endedAtEditedAt !== null)
  )
    return entry;

  const end = new Date(
    Math.max(
      entry.startedAt.getTime(),
      (target?.startedAt ?? entry.startedAt).getTime(),
      stop.getTime(),
    ),
  );
  const previous = target?.stoppedAt ?? (last ? entry.endedAt : null);
  if (previous !== null && end >= previous) return entry;
  if (target !== undefined) {
    statements.push(
      db.update(timerRuns).set({ stoppedAt: end }).where(eq(timerRuns.id, target.id)),
    );
  }
  if (last) {
    const updated = { ...entry, endedAt: end };
    statements.push(db.update(timeEntries).set({ endedAt: end }).where(ownEntry(userId, entry.id)));
    return entry.endedAt === null ? mergeNeighbours(write, updated) : updated;
  }
  const next = runs[index + 1];
  if (next === undefined || next.startedAt.getTime() - end.getTime() <= MERGE_GAP_MS) return entry;
  return splitEntry(write, entry, runs, index, end);
}

export async function entryForRun(
  { db, userId }: SessionWrite,
  id: string,
  runId?: string,
): Promise<TimeEntryRow> {
  if (runId !== undefined) {
    const [run] = await db
      .select({ entryId: timerRuns.entryId })
      .from(timerRuns)
      .innerJoin(
        timeEntries,
        and(
          eq(timeEntries.id, id),
          eq(timeEntries.userId, userId),
          eq(timeEntries.taskId, timerRuns.taskId),
        ),
      )
      .where(and(eq(timerRuns.id, runId), eq(timerRuns.userId, userId)));
    if (run !== undefined) return requireEntry(db, userId, run.entryId);
  }
  return requireEntry(db, userId, id);
}

function splitEntry(
  write: SessionWrite,
  entry: TimeEntryRow,
  runs: TimerRunRow[],
  index: number,
  end: Date,
): TimeEntryRow {
  const { db, userId, statements } = write;
  const first = runs.slice(0, index + 1);
  const tail = runs.slice(index + 1);
  const target = first.at(-1);
  const next = tail[0];
  if (!target || !next) return entry;
  const changes = {
    endedAt: end,
    runId: target.id,
    remindedAt: null,
    endedAtEditedAt: null,
    note: mergedNote(first),
    noteEditedAt: latestDate(first.map((run) => run.noteEditedAt)),
  };
  const second = {
    ...newEntry(userId, entry.taskId, next.startedAt),
    endedAt: entry.endedAt,
    runId: entry.runId,
    remindedAt: entry.remindedAt,
    endedAtEditedAt: entry.endedAtEditedAt,
    note: mergedNote(tail),
    noteEditedAt: latestDate(tail.map((run) => run.noteEditedAt)),
  };
  write.splitSession = second;
  statements.push(
    db.update(timeEntries).set(changes).where(ownEntry(userId, entry.id)),
    db.insert(timeEntries).values(second),
    db
      .update(timerRuns)
      .set({ entryId: second.id })
      .where(and(eq(timerRuns.entryId, entry.id), gt(timerRuns.seq, target.seq))),
  );
  return { ...entry, ...changes };
}
