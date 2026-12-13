import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Database } from "../db/client.ts";
import { idempotencyKeys } from "../db/schema.ts";
import type { AuthedEnv } from "../env.ts";
import { validationError } from "./errors.ts";

const IDEMPOTENCY_HEADER = "Idempotency-Key";
const MAX_KEY_LENGTH = 128;
const MAX_CONTROL_CODE = 0x1f;
const DELETE_CODE = 0x7f;

export type IdempotentReply<Body> = {
  status: ContentfulStatusCode;
  body: Body;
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

export async function runIdempotent<Body>(
  db: Database,
  userId: string,
  key: string | null,
  now: Date,
  status: ContentfulStatusCode,
  action: () => Promise<Body>,
): Promise<IdempotentReply<Body>> {
  if (key === null) return { status, body: await action() };
  const existing = await findReply<Body>(db, userId, key);
  if (existing !== undefined) return existing;
  try {
    const body = await action();
    await storeReply(db, userId, key, status, body, now);
    return { status, body };
  } catch (error) {
    const raced = await findReply<Body>(db, userId, key);
    if (raced !== undefined) return raced;
    throw error;
  }
}

async function findReply<Body>(
  db: Database,
  userId: string,
  key: string,
): Promise<IdempotentReply<Body> | undefined> {
  const row = await db.query.idempotencyKeys.findFirst({
    where: and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)),
  });
  if (row === undefined) return undefined;
  return {
    status: row.status as ContentfulStatusCode,
    body: JSON.parse(row.body) as Body,
  };
}

async function storeReply(
  db: Database,
  userId: string,
  key: string,
  status: ContentfulStatusCode,
  body: unknown,
  now: Date,
): Promise<void> {
  await db
    .insert(idempotencyKeys)
    .values({ userId, key, status, body: JSON.stringify(body), createdAt: now })
    .onConflictDoNothing();
}

function isValidKey(value: string): boolean {
  if (value.length === 0 || value.length > MAX_KEY_LENGTH) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= MAX_CONTROL_CODE || code === DELETE_CODE) return false;
  }
  return true;
}
