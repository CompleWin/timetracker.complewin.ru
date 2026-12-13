import { SESSION_NOTE_MAX_LENGTH } from "@stt/shared";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Database } from "../db/client.ts";
import { timeEntries, timerRuns } from "../db/schema.ts";
import { liveEntries, stoppedAt, type TimeEntryRow } from "./time-entries.ts";

export const MERGE_GAP_MS = 60_000;

const NOTE_SEPARATOR = "\n";

export async function mergeNeighbours(
  db: Database,
  row: TimeEntryRow,
  now: Date,
): Promise<TimeEntryRow> {
  const chain = [await previousNeighbour(db, row), row, await nextNeighbour(db, row)].filter(
    (entry) => entry !== undefined,
  );
  const [head] = chain;
  const last = chain.at(-1);
  if (chain.length < 2 || head === undefined || last === undefined) return row;
  const note = mergedNote(chain);
  if (note.length > SESSION_NOTE_MAX_LENGTH) return row;
  const restIds = chain.slice(1).map(({ id }) => id);
  const noteEditedAt = latestDate(chain.map((entry) => entry.noteEditedAt));
  const [, , merged] = await db.batch([
    db.update(timerRuns).set({ entryId: head.id }).where(inArray(timerRuns.entryId, restIds)),
    db
      .update(timeEntries)
      .set({ deletedAt: now, endedAt: sql`coalesce(${timeEntries.endedAt}, ${stoppedAt(now)})` })
      .where(inArray(timeEntries.id, restIds)),
    db
      .update(timeEntries)
      .set({
        endedAt: last.endedAt,
        note,
        remindedAt: last.remindedAt,
        runId: last.runId,
        endedAtEditedAt: last.endedAtEditedAt,
        noteEditedAt,
      })
      .where(eq(timeEntries.id, head.id))
      .returning(),
  ]);
  const [mergedRow] = merged;
  if (mergedRow === undefined) throw new Error(`Session ${head.id} was not merged`);
  return mergedRow;
}

export async function resumeRecentSession(
  db: Database,
  userId: string,
  taskId: string,
  startedAt: Date,
  runId: string,
): Promise<TimeEntryRow | undefined> {
  const [recent] = await db
    .select({ id: timeEntries.id, startedAt: timeEntries.startedAt, endedAt: timeEntries.endedAt })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.taskId, taskId),
        liveEntries,
        lte(timeEntries.endedAt, startedAt),
        gte(timeEntries.endedAt, new Date(startedAt.getTime() - MERGE_GAP_MS)),
      ),
    )
    .orderBy(desc(timeEntries.endedAt))
    .limit(1);
  if (recent === undefined || recent.endedAt === null) return undefined;
  const [resumed] = await db
    .update(timeEntries)
    .set({ endedAt: null, remindedAt: null, runId, endedAtEditedAt: null })
    .where(
      and(eq(timeEntries.id, recent.id), isNotNull(timeEntries.endedAt), noRunning(db, taskId)),
    )
    .returning();
  if (resumed === undefined) return undefined;
  await appendResumedRun(
    db,
    userId,
    taskId,
    resumed.id,
    recent.startedAt,
    recent.endedAt,
    startedAt,
    runId,
  );
  return resumed;
}

async function appendResumedRun(
  db: Database,
  userId: string,
  taskId: string,
  entryId: string,
  previousStartedAt: Date,
  previousEndedAt: Date,
  startedAt: Date,
  runId: string,
): Promise<void> {
  const existing = await db
    .select({ seq: timerRuns.seq })
    .from(timerRuns)
    .where(eq(timerRuns.entryId, entryId))
    .orderBy(desc(timerRuns.seq))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(timerRuns).values([
      {
        id: crypto.randomUUID(),
        userId,
        taskId,
        entryId,
        startedAt: previousStartedAt,
        stoppedAt: previousEndedAt,
        seq: 0,
      },
      { id: runId, userId, taskId, entryId, startedAt, stoppedAt: null, seq: 1 },
    ]);
    return;
  }
  await db.insert(timerRuns).values({
    id: runId,
    userId,
    taskId,
    entryId,
    startedAt,
    stoppedAt: null,
    seq: (existing[0]?.seq ?? 0) + 1,
  });
}

function latestDate(dates: (Date | null)[]): Date | null {
  let latest: Date | null = null;
  for (const date of dates) {
    if (date !== null && (latest === null || date.getTime() > latest.getTime())) latest = date;
  }
  return latest;
}

function noRunning(db: Database, taskId: string) {
  const running = alias(timeEntries, "running");
  return notExists(
    db
      .select({ id: running.id })
      .from(running)
      .where(and(eq(running.taskId, taskId), isNull(running.endedAt))),
  );
}

async function previousNeighbour(
  db: Database,
  row: TimeEntryRow,
): Promise<TimeEntryRow | undefined> {
  const [previous] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        sameTaskOthers(row),
        isNotNull(timeEntries.endedAt),
        lte(timeEntries.endedAt, row.startedAt),
        gte(timeEntries.endedAt, new Date(row.startedAt.getTime() - MERGE_GAP_MS)),
      ),
    )
    .orderBy(desc(timeEntries.endedAt))
    .limit(1);
  return previous;
}

async function nextNeighbour(db: Database, row: TimeEntryRow): Promise<TimeEntryRow | undefined> {
  if (row.endedAt === null) return undefined;
  const [next] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        sameTaskOthers(row),
        gte(timeEntries.startedAt, row.endedAt),
        lte(timeEntries.startedAt, new Date(row.endedAt.getTime() + MERGE_GAP_MS)),
      ),
    )
    .orderBy(asc(timeEntries.startedAt))
    .limit(1);
  return next;
}

function sameTaskOthers(row: TimeEntryRow) {
  return and(eq(timeEntries.taskId, row.taskId), liveEntries, ne(timeEntries.id, row.id));
}

function mergedNote(chain: TimeEntryRow[]): string {
  return chain
    .map(({ note }) => note)
    .filter((note) => note !== "")
    .join(NOTE_SEPARATOR);
}
