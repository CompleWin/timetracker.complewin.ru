import { z } from "zod";
import { isoDateTime, periodQuery } from "./time.ts";

export const MAX_RUNNING_TIMERS = 20;

export const SESSION_NOTE_MAX_LENGTH = 10_000;

export const TASK_SESSIONS_MAX_LIMIT = 200;

const TASK_SESSIONS_DEFAULT_LIMIT = 50;

export const sessionSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationSec: z.number(),
  note: z.string(),
  runId: z.string().nullable(),
});

export type Session = z.infer<typeof sessionSchema>;

const sessionIntervalSchema = z.object({
  startedAt: isoDateTime,
  endedAt: isoDateTime.nullable(),
});

export const sessionOverlapSchema = z.object({
  attempted: sessionIntervalSchema,
  conflictingSession: sessionIntervalSchema.extend({ note: z.string() }),
});

export type SessionOverlap = z.infer<typeof sessionOverlapSchema>;

type Interval = SessionOverlap["attempted"];
type ConflictSession = SessionOverlap["conflictingSession"];

function endMs({ endedAt }: Interval): number {
  return endedAt === null ? Infinity : Date.parse(endedAt);
}

export function sessionIntersection(a: Interval, b: Interval): Interval | null {
  const startedAt = Date.parse(a.startedAt) >= Date.parse(b.startedAt) ? a.startedAt : b.startedAt;
  const endedAt = endMs(a) <= endMs(b) ? a.endedAt : b.endedAt;
  if (endedAt !== null && Date.parse(startedAt) >= Date.parse(endedAt)) return null;
  return { startedAt, endedAt };
}

export function mergeSessionConflict(
  device: ConflictSession,
  journal: ConflictSession,
): ConflictSession {
  return {
    startedAt:
      Date.parse(device.startedAt) < Date.parse(journal.startedAt)
        ? device.startedAt
        : journal.startedAt,
    endedAt: endMs(device) > endMs(journal) ? device.endedAt : journal.endedAt,
    note: [...new Set([journal.note, device.note])].filter(Boolean).join("\n"),
  };
}

export const sessionWithTaskSchema = sessionSchema.extend({
  task: z.object({
    id: z.string(),
    title: z.string(),
    projectId: z.string().nullable(),
  }),
});

export type SessionWithTask = z.infer<typeof sessionWithTaskSchema>;

export const sessionResponse = z.object({
  session: sessionSchema,
  mergedSessionIds: z.array(z.string()).optional(),
  splitSession: sessionSchema.optional(),
});

export type SessionChange = z.infer<typeof sessionResponse>;

export const sessionsResponse = z.object({ sessions: z.array(sessionSchema) });

export const sessionsWithTaskResponse = z.object({ sessions: z.array(sessionWithTaskSchema) });

const sessionNote = z.string().max(SESSION_NOTE_MAX_LENGTH);

export const startTimerBody = z.object({
  startedAt: isoDateTime.optional(),
});

export type StartTimerBody = z.infer<typeof startTimerBody>;

export const stopSessionBody = z.object({
  stoppedAt: isoDateTime,
  runId: z.string().min(1).optional(),
});

export type StopSessionBody = z.infer<typeof stopSessionBody>;

export const sessionFieldEditedAtSchema = z.object({
  startedAt: isoDateTime.optional(),
  endedAt: isoDateTime.optional(),
  note: isoDateTime.optional(),
});

export type SessionFieldEditedAt = z.infer<typeof sessionFieldEditedAtSchema>;

export const createSessionBody = z.object({
  startedAt: isoDateTime,
  endedAt: isoDateTime,
  note: sessionNote.default(""),
});

export type CreateSessionBody = z.input<typeof createSessionBody>;

export const updateSessionBody = z
  .object({
    note: sessionNote.optional(),
    startedAt: isoDateTime.optional(),
    endedAt: isoDateTime.optional(),
    fieldEditedAt: sessionFieldEditedAtSchema.optional(),
    replaceSessionIds: z
      .array(z.string())
      .refine(
        (ids) =>
          new Set(ids).size === ids.length && ids.every((id) => z.uuid().safeParse(id).success),
        { message: "Expected unique session UUIDs" },
      )
      .optional(),
    resume: z.boolean().optional(),
  })
  .refine(({ resume, endedAt }) => !resume || endedAt === undefined, {
    path: ["endedAt"],
    message: "Cannot end and resume a session together",
  })
  .refine(
    ({ note, startedAt, endedAt, resume }) =>
      note !== undefined || startedAt !== undefined || endedAt !== undefined || resume === true,
    { message: "At least one field must be provided" },
  );

export type UpdateSessionBody = z.infer<typeof updateSessionBody>;

export const taskSessionsQuery = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(TASK_SESSIONS_MAX_LIMIT)
    .default(TASK_SESSIONS_DEFAULT_LIMIT),
  before: isoDateTime.optional(),
});

export type TaskSessionsQuery = z.infer<typeof taskSessionsQuery>;

export { PERIOD_MAX_SEC as SESSION_PERIOD_MAX_SEC } from "./time.ts";

export const sessionPeriodQuery = periodQuery.safeExtend({
  taskId: z.string().optional(),
  overlap: z.enum(["true", "false"]).optional(),
});

export type SessionPeriodQuery = z.infer<typeof sessionPeriodQuery>;
