import { SESSION_NOTE_MAX_LENGTH } from "@stt/shared";
import { and, asc, desc, eq, gte, inArray, isNotNull, lte, ne, sql } from "drizzle-orm";
import type { SessionWrite } from "../http/idempotency.ts";
import type { Database } from "../db/client.ts";
import { timeEntries, timerRuns } from "../db/schema.ts";
import { liveEntries, stoppedAt, type TimeEntryRow } from "./time-entries.ts";

export const MERGE_GAP_MS = 60_000;

const NOTE_SEPARATOR = "\n";

export function newEntry(userId: string, taskId: string, startedAt: Date): TimeEntryRow {
  return {
    id: crypto.randomUUID(),
    userId,
    taskId,
    startedAt,
    endedAt: null,
    runId: null,
    note: "",
    startedAtEditedAt: null,
    endedAtEditedAt: null,
    noteEditedAt: null,
    deletedAt: null,
    notionBlockId: null,
    notionLine: null,
    remindedAt: null,
  };
}

export async function mergeNeighbours(
  write: SessionWrite,
  row: TimeEntryRow,
  rowHistoryLength?: number,
): Promise<TimeEntryRow> {
  const { db, now, statements } = write;
  const chain = [await previousNeighbour(db, row), row, await nextNeighbour(db, row)].filter(
    (entry) => entry !== undefined,
  );
  const [head] = chain;
  const last = chain.at(-1);
  if (chain.length < 2 || head === undefined || last === undefined) return row;
  const note = mergedNote(chain);
  if (note.length > SESSION_NOTE_MAX_LENGTH) return row;
  const restIds = chain.slice(1).map(({ id }) => id);
  write.mergedSessionIds = [...(write.mergedSessionIds ?? []), ...restIds];
  const noteEditedAt = latestDate(chain.map((entry) => entry.noteEditedAt));
  let offset = 0;
  for (const entry of chain) {
    const length =
      entry === row && rowHistoryLength !== undefined
        ? rowHistoryLength
        : await ensureHistory(write, entry);
    if (entry.id !== head.id) {
      statements.push(
        db
          .update(timerRuns)
          .set({ entryId: head.id, seq: sql`${timerRuns.seq} + ${offset}` })
          .where(eq(timerRuns.entryId, entry.id)),
      );
    }
    offset += length;
  }
  const changes = {
    endedAt: last.endedAt,
    note,
    remindedAt: last.remindedAt,
    runId: last.runId,
    endedAtEditedAt: last.endedAtEditedAt,
    noteEditedAt,
  };
  statements.push(
    db
      .update(timeEntries)
      .set({ deletedAt: now, endedAt: sql`coalesce(${timeEntries.endedAt}, ${stoppedAt(now)})` })
      .where(inArray(timeEntries.id, restIds)),
    db.update(timeEntries).set(changes).where(eq(timeEntries.id, head.id)),
  );
  return { ...head, ...changes };
}

export async function resumeRecentSession(
  write: SessionWrite,
  taskId: string,
  startedAt: Date,
  runId: string,
): Promise<TimeEntryRow | undefined> {
  const { db, userId, statements } = write;
  const [recent] = await db
    .select()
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
  const seq = await ensureHistory(write, recent);
  const changes = { endedAt: null, remindedAt: null, runId, endedAtEditedAt: null };
  statements.push(
    db.update(timeEntries).set(changes).where(eq(timeEntries.id, recent.id)),
    db.insert(timerRuns).values({ id: runId, userId, taskId, entryId: recent.id, startedAt, seq }),
  );
  return { ...recent, ...changes };
}

async function ensureHistory(
  { db, statements }: SessionWrite,
  entry: TimeEntryRow,
): Promise<number> {
  const [last] = await db
    .select({ seq: timerRuns.seq })
    .from(timerRuns)
    .where(eq(timerRuns.entryId, entry.id))
    .orderBy(desc(timerRuns.seq))
    .limit(1);
  if (last !== undefined) return last.seq + 1;
  statements.push(
    db.insert(timerRuns).values({
      id: entry.runId ?? crypto.randomUUID(),
      userId: entry.userId,
      taskId: entry.taskId,
      entryId: entry.id,
      startedAt: entry.startedAt,
      stoppedAt: entry.endedAt,
      manual: entry.runId === null,
      endedAtEditedAt: entry.endedAtEditedAt,
      note: entry.note,
      noteEditedAt: entry.noteEditedAt,
    }),
  );
  return 1;
}

export function latestDate(dates: (Date | null)[]): Date | null {
  let latest: Date | null = null;
  for (const date of dates) {
    if (date !== null && (latest === null || date.getTime() > latest.getTime())) latest = date;
  }
  return latest;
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

export function mergedNote(chain: { note: string }[]): string {
  return chain
    .map(({ note }) => note)
    .filter((note) => note !== "")
    .join(NOTE_SEPARATOR);
}
