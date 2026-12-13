import type { Session } from "@stt/shared";
import * as api from "../api.ts";
import { deleteQueueRecords, listUserQueue, putQueueRecord, replaceQueueRecords } from "./db.ts";
import { pendingRecords } from "./projection.ts";
import type { EditQueueRecord, QueueFailure, QueueRecord } from "./types.ts";

export type SyncOutcome = {
  changed: boolean;
  unauthorized: boolean;
  temporaryError: boolean;
  retryAfterMs?: number;
  deferredByLock: boolean;
};

const LOCK_PREFIX = "stt-offline-sync:";
const CHANNEL_NAME = "stt-offline-sync";

type QueueChangeSource = "local" | "server";

type SyncChannelMessage = {
  type: "changed";
  userId: string;
  source: QueueChangeSource;
};

let channel: BroadcastChannel | null = null;

function syncChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  channel ??= new BroadcastChannel(CHANNEL_NAME);
  return channel;
}

export function broadcastQueueChange(userId: string, source: QueueChangeSource = "local"): void {
  try {
    syncChannel()?.postMessage({ type: "changed", userId, source } satisfies SyncChannelMessage);
  } catch {
    return;
  }
}

export function listenQueueChanges(
  listener: (userId: string, source: QueueChangeSource) => void,
): () => void {
  const ch = syncChannel();
  if (ch === null) return () => undefined;
  const handler = (event: MessageEvent<unknown>): void => {
    const data = event.data as Partial<SyncChannelMessage> | null;
    if (data?.type === "changed" && typeof data.userId === "string") {
      listener(data.userId, data.source === "server" ? "server" : "local");
    }
  };
  ch.addEventListener("message", handler);
  return () => ch.removeEventListener("message", handler);
}

export async function runQueueSync(
  userId: string,
  onProgress: () => Promise<void>,
): Promise<SyncOutcome> {
  const run = () => syncUserQueue(userId, onProgress);
  if (typeof navigator !== "undefined" && navigator.locks !== undefined) {
    let lockedResult: SyncOutcome | undefined;
    await navigator.locks.request(
      `${LOCK_PREFIX}${userId}`,
      { ifAvailable: true },
      async (lock) => {
        if (lock === null) {
          lockedResult = {
            changed: false,
            unauthorized: false,
            temporaryError: false,
            deferredByLock: true,
          };
          return;
        }
        lockedResult = await run();
      },
    );
    if (lockedResult !== undefined) return lockedResult;
  }
  return run();
}

async function syncUserQueue(
  userId: string,
  onProgress: () => Promise<void>,
): Promise<SyncOutcome> {
  const all = await listUserQueue(userId);
  const pending = pendingRecords(all);
  if (pending.length === 0) {
    return { changed: false, unauthorized: false, temporaryError: false, deferredByLock: false };
  }

  const blockedTargets = new Set<string>();
  let changed = false;
  let temporaryError = false;
  let retryAfterMs: number | undefined;

  for (const record of pending) {
    const target = targetOf(record);
    if (blockedTargets.has(target)) continue;
    const step = await deliverRecord(record);
    if (step.kind === "unauthorized") {
      return {
        changed,
        unauthorized: true,
        temporaryError: false,
        deferredByLock: false,
      };
    }
    if (step.kind === "temporary") {
      temporaryError = true;
      blockedTargets.add(target);
      if (step.retryAfterMs !== undefined) {
        retryAfterMs =
          retryAfterMs === undefined
            ? step.retryAfterMs
            : Math.min(retryAfterMs, step.retryAfterMs);
      }
      if (!navigator.onLine) break;
      continue;
    }
    if (step.kind === "failed") {
      await putQueueRecord({ ...record, status: "failed", failure: step.failure });
      blockedTargets.add(target);
    }
    changed = true;
    await onProgress();
    broadcastQueueChange(userId, "server");
  }

  return {
    changed,
    unauthorized: false,
    temporaryError,
    retryAfterMs,
    deferredByLock: false,
  };
}

type DeliveryStep =
  | { kind: "done" }
  | { kind: "unauthorized" }
  | { kind: "temporary"; retryAfterMs?: number }
  | { kind: "failed"; failure: QueueFailure };

async function deliverRecord(record: QueueRecord): Promise<DeliveryStep> {
  try {
    if (record.kind === "start") {
      const session = await api.startTimer(
        record.taskId,
        { startedAt: record.startedAt },
        { idempotencyKey: record.idempotencyKey },
      );
      return await finishStartDelivery(record, session);
    }
    if (record.kind === "create") {
      await api.createSession(
        record.taskId,
        { startedAt: record.startedAt, endedAt: record.endedAt, note: record.note },
        { idempotencyKey: record.idempotencyKey },
      );
      await deleteQueueRecords([record.id]);
      return { kind: "done" };
    }
    if (record.kind === "stop") {
      await api.stopSession(
        record.sessionId,
        {
          stoppedAt: record.stoppedAt,
          ...(record.runId !== null && { runId: record.runId }),
        },
        { idempotencyKey: record.idempotencyKey },
      );
      await deleteQueueRecords([record.id]);
      return { kind: "done" };
    }
    await api.updateSession(
      record.sessionId,
      { ...record.changes, fieldEditedAt: record.fieldEditedAt },
      { idempotencyKey: record.idempotencyKey },
    );
    await deleteQueueRecords([record.id]);
    return { kind: "done" };
  } catch (error) {
    return classifyError(error);
  }
}

async function finishStartDelivery(
  record: Extract<QueueRecord, { kind: "start" }>,
  session: Session,
): Promise<DeliveryStep> {
  if (record.note === "" && record.noteEditedAt === null) {
    await deleteQueueRecords([record.id]);
    return { kind: "done" };
  }
  const noteRecord: EditQueueRecord = {
    id: crypto.randomUUID(),
    userId: record.userId,
    kind: "edit",
    sessionId: session.id,
    taskId: record.taskId,
    taskTitle: record.taskTitle,
    projectId: record.projectId,
    baseStartedAt: session.startedAt,
    baseEndedAt: session.endedAt,
    baseNote: session.note,
    changes: { note: record.note },
    fieldEditedAt: { note: record.noteEditedAt ?? record.startedAt },
    idempotencyKey: `${record.idempotencyKey}:note`,
    createdAt: record.createdAt,
    status: "pending",
  };
  await replaceQueueRecords([record.id], [noteRecord]);
  return deliverRecord(noteRecord);
}

function classifyError(error: unknown): DeliveryStep {
  if (error instanceof api.NetworkError) return { kind: "temporary" };
  if (!(error instanceof api.HttpError)) return { kind: "temporary" };
  if (error.status === 401) return { kind: "unauthorized" };
  if (error.status === 429 || error.status >= 500) {
    return { kind: "temporary", retryAfterMs: error.retryAfterMs };
  }
  return {
    kind: "failed",
    failure: {
      code: error.code ?? "failed",
      fields: error.fields,
      ...(error.code === "overlap" && error.overlap !== undefined && { overlap: error.overlap }),
    },
  };
}

function targetOf(record: QueueRecord): string {
  return record.kind === "start" || record.kind === "create"
    ? record.localSessionId
    : record.sessionId;
}
