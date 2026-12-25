import type { SessionChange } from "@stt/shared";
import { and, eq, lte } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Database } from "../db/client.ts";
import { idempotencyKeys, users } from "../db/schema.ts";
import { queueSessionChange } from "../sync/outbox.ts";
import { toSession, type TimeEntryRow } from "../timers/time-entries.ts";
import type { AuthedEnv } from "../env.ts";
import { notFound, validationError } from "./errors.ts";

const IDEMPOTENCY_HEADER = "Idempotency-Key";
const MAX_KEY_LENGTH = 128;
const MAX_CONTROL_CODE = 0x1f;
const DELETE_CODE = 0x7f;
const IDEMPOTENCY_KEY_TTL_MS = 30 * 86_400_000;

export type SessionWrite = {
  db: Database;
  userId: string;
  now: Date;
  statements: BatchItem<"sqlite">[];
  mergedSessionIds?: string[];
  splitSession?: TimeEntryRow;
};

type IdempotentReply = {
  status: ContentfulStatusCode;
  body: SessionChange;
};

export function readIdempotencyKey(c: Context<AuthedEnv>): string | null {
  const value = c.req.raw.headers.get(IDEMPOTENCY_HEADER);
  if (value === null) return null;
  if (!isValidKey(value)) {
    throw validationError({
      [IDEMPOTENCY_HEADER]: "Must be 1 to 128 printable characters without control characters",
    });
  }
  return value;
}

const MAX_WRITE_ATTEMPTS = 6;

export async function runIdempotent(
  db: Database,
  userId: string,
  key: string | null,
  now: Date,
  status: ContentfulStatusCode,
  prepare: (write: SessionWrite) => Promise<TimeEntryRow>,
): Promise<IdempotentReply> {
  for (let attempt = 1; ; attempt++) {
    if (key !== null) {
      const existing = await findReply(db, userId, key);
      if (existing !== undefined) return existing;
    }
    const revision = await readRevision(db, userId);
    const statements: SessionWrite["statements"] = [];
    try {
      const write: SessionWrite = { db, userId, now, statements };
      const entry = await prepare(write);
      const body: SessionChange = { session: toSession(entry, now) };
      if (write.mergedSessionIds) body.mergedSessionIds = write.mergedSessionIds;
      if (write.splitSession) body.splitSession = toSession(write.splitSession, now);
      if (statements.length > 0) statements.push(queueSessionChange(db, userId, entry.taskId, now));
      if (key !== null) {
        const expiredBefore = new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS);
        statements.push(
          db
            .delete(idempotencyKeys)
            .where(
              and(
                eq(idempotencyKeys.userId, userId),
                lte(idempotencyKeys.createdAt, expiredBefore),
              ),
            ),
          db.insert(idempotencyKeys).values({
            userId,
            key,
            status,
            body: JSON.stringify(body),
            createdAt: now,
          }),
        );
      }
      if (statements.length > 0) {
        await db.batch([
          db
            .update(users)
            .set({ timerRevision: revision + 1 })
            .where(eq(users.id, userId)),
          ...statements,
        ]);
      }
      return { status, body };
    } catch (error) {
      if (key !== null) {
        const raced = await findReply(db, userId, key);
        if (raced !== undefined) return raced;
      }
      if (attempt >= MAX_WRITE_ATTEMPTS || (await readRevision(db, userId)) === revision)
        throw error;
    }
  }
}

async function readRevision(db: Database, userId: string): Promise<number> {
  const [row] = await db
    .select({ revision: users.timerRevision })
    .from(users)
    .where(eq(users.id, userId));
  if (!row) throw notFound();
  return row.revision;
}

async function findReply(
  db: Database,
  userId: string,
  key: string,
): Promise<IdempotentReply | undefined> {
  const row = await db.query.idempotencyKeys.findFirst({
    where: and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)),
  });
  if (row === undefined) return undefined;
  return {
    status: row.status as ContentfulStatusCode,
    body: JSON.parse(row.body) as IdempotentReply["body"],
  };
}

function isValidKey(value: string): boolean {
  if (value.length === 0 || value.length > MAX_KEY_LENGTH) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= MAX_CONTROL_CODE || code === DELETE_CODE) return false;
  }
  return true;
}
