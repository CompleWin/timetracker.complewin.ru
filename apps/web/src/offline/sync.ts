import type { SessionChange } from "@stt/shared";
import * as api from "../api.ts";
import { changeQueue } from "./db.ts";
import { pendingRecords } from "./projection.ts";
import {
  changesTaskTimeline,
  isLocalId,
  type CreateQueueRecord,
  type EditQueueRecord,
  type QueueFailure,
  type QueueRecord,
  type StartQueueRecord,
} from "./types.ts";
import { applyLocalEdit, endedAfterStart } from "./local-edit.ts";

export type SyncOutcome = {
  changed: boolean;
  unauthorized: boolean;
  temporaryError: boolean;
  retryAfterMs?: number;
  deferredByLock: boolean;
};

const LOCK_PREFIX = "stt-offline-sync:";
const CHANNEL_NAME = "stt-offline-sync";

type QueueChangeSource = "local" | "server" | "account";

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
      listener(
        data.userId,
        data.source === "server" || data.source === "account" ? data.source : "local",
      );
    }
  };
  ch.addEventListener("message", handler);
  return () => ch.removeEventListener("message", handler);
}

export async function runQueueSync(
  userId: string,
  onProgress: () => Promise<void>,
  isOwner: () => boolean,
  retryDelayMs: number,
): Promise<SyncOutcome> {
  const run = () => syncUserQueue(userId, onProgress, isOwner, retryDelayMs);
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

type FoldedRef = { id: string; idempotencyKey: string };

type DeliveryPlan = {
  record: QueueRecord;
  foldedCreate?: CreateQueueRecord;
  foldedRefs: FoldedRef[];
};

async function syncUserQueue(
  userId: string,
  onProgress: () => Promise<void>,
  isOwner: () => boolean,
  retryDelayMs: number,
): Promise<SyncOutcome> {
  const blockedTargets = new Set<string>();
  let changed = false;
  let nextRetry = Infinity;

  while (isOwner()) {
    const plan = await changeQueue<DeliveryPlan | undefined>(userId, (records) => {
      // An earlier change may affect overlap checks or merge a note's target session.
      const blockedTasks = new Set<string>();
      const blockedNoteTasks = new Set<string>();
      const next = pendingRecords(records).find((item) => {
        const changesTime = changesTaskTimeline(item);
        if (item.retryAt !== undefined && item.retryAt > Date.now()) {
          blockedTargets.add(targetOf(item));
          nextRetry = Math.min(nextRetry, item.retryAt);
        }
        if (blockedTargets.has(targetOf(item))) {
          if (changesTime) blockedTasks.add(item.taskId);
          else blockedNoteTasks.add(item.taskId);
          return false;
        }
        if (item.kind !== "start" && item.kind !== "create" && isLocalId(item.sessionId)) {
          if (changesTime) blockedTasks.add(item.taskId);
          else blockedNoteTasks.add(item.taskId);
          return false;
        }
        if (blockedTasks.has(item.taskId)) return false;
        if (changesTime && blockedNoteTasks.has(item.taskId)) {
          blockedTasks.add(item.taskId);
          return false;
        }
        return true;
      });
      if (next === undefined) return { result: undefined };
      const folded =
        next.kind === "start" && next.attempted ? foldStartForDelivery(next, records) : undefined;
      const result: DeliveryPlan = {
        record: next,
        foldedCreate: folded?.create,
        foldedRefs: folded?.refs ?? [],
      };
      if (next.attempted) return { result };
      // Remember whether an earlier attempt may already have succeeded.
      return { result, put: [{ ...next, attempted: true }] };
    });
    if (plan === undefined || !isOwner()) break;
    const { record } = plan;
    const target = targetOf(record);
    const step = await deliverRecord(plan);
    if (step.kind === "unauthorized") {
      return {
        changed,
        unauthorized: true,
        temporaryError: false,
        deferredByLock: false,
      };
    }
    if (step.kind === "temporary") {
      const persistedRetryAt =
        step.retryAfterMs !== undefined ? Date.now() + step.retryAfterMs : undefined;
      const effectiveRetryAt = persistedRetryAt ?? Date.now() + retryDelayMs;
      await changeQueue(userId, (records) => {
        const current = records.find(
          (item) => item.id === record.id && item.idempotencyKey === record.idempotencyKey,
        );
        if (!current) return { result: undefined };
        if (current.kind === "start" && !record.attempted && step.rateLimited) {
          // A first 429 rules out a created timer. Fold edits made during the request too.
          const { local, remove } = foldLocalChanges(current, records);
          return {
            result: undefined,
            put: [{ ...local, attempted: false, retryAt: persistedRetryAt }],
            remove,
          };
        }
        if (persistedRetryAt === undefined) return { result: undefined };
        return { result: undefined, put: [{ ...current, retryAt: persistedRetryAt }] };
      });
      blockedTargets.add(target);
      nextRetry = Math.min(nextRetry, effectiveRetryAt);
      if (!navigator.onLine) break;
      continue;
    }
    if (step.kind === "failed") {
      await rejectRecord(record, step.failure, plan.foldedCreate);
    }
    changed = true;
    await onProgress();
    broadcastQueueChange(userId, "server");
  }

  return {
    changed,
    unauthorized: false,
    temporaryError: Number.isFinite(nextRetry),
    retryAfterMs: Number.isFinite(nextRetry) ? Math.max(0, nextRetry - Date.now()) : undefined,
    deferredByLock: false,
  };
}

type DeliveryStep =
  | { kind: "done" }
  | { kind: "unauthorized" }
  | { kind: "temporary"; retryAfterMs?: number; rateLimited?: boolean }
  | { kind: "failed"; failure: QueueFailure };

async function deliverRecord(plan: DeliveryPlan): Promise<DeliveryStep> {
  const { record, foldedCreate, foldedRefs } = plan;
  const options = { idempotencyKey: record.idempotencyKey, userId: record.userId };
  try {
    if (foldedCreate !== undefined) {
      // Reuse the original start key: a fresh server creates the finished interval directly,
      // while a server that committed the first start replays its running session (endedAt: null, no merges).
      const change = await api.createSession(
        foldedCreate.taskId,
        {
          startedAt: foldedCreate.startedAt,
          endedAt: foldedCreate.endedAt,
          note: foldedCreate.note,
        },
        options,
      );
      const isReplayedStart =
        change.session.endedAt === null && (change.mergedSessionIds?.length ?? 0) === 0;
      if (isReplayedStart) {
        await confirmRecord(record, change);
      } else {
        await confirmRecord(foldedCreate, change, foldedRefs);
      }
      return { kind: "done" };
    }
    let change: SessionChange;
    switch (record.kind) {
      case "start":
        change = await api.startTimer(record.taskId, { startedAt: record.startedAt }, options);
        break;
      case "create":
        change = await api.createSession(
          record.taskId,
          { startedAt: record.startedAt, endedAt: record.endedAt, note: record.note },
          options,
        );
        break;
      case "stop":
        change = await api.stopSession(
          record.sessionId,
          { stoppedAt: record.stoppedAt, ...(record.runId !== null && { runId: record.runId }) },
          options,
        );
        break;
      case "edit":
        change = await api.updateSession(
          record.sessionId,
          {
            ...record.changes,
            fieldEditedAt: record.fieldEditedAt,
            replaceSessionIds: record.replaceSessionIds,
            resume: record.resume,
          },
          options,
        );
        break;
    }
    await confirmRecord(record, change);
    return { kind: "done" };
  } catch (error) {
    return classifyError(error);
  }
}

async function confirmRecord(
  record: QueueRecord,
  change: SessionChange,
  foldedRefs: readonly FoldedRef[] = [],
): Promise<void> {
  const { session, mergedSessionIds = [], splitSession } = change;
  const localId =
    record.kind === "start" || record.kind === "create" ? record.localSessionId : undefined;
  const aliases = new Set(mergedSessionIds);
  if (localId) aliases.add(localId);
  if (
    (record.kind === "stop" || record.kind === "edit") &&
    record.sessionId !== session.id &&
    (record.kind === "edit" || Date.parse(session.startedAt) <= Date.parse(record.startedAt))
  ) {
    // A stop/edit succeeded against a session already merged on another device;
    // rebind dependent queued edits from the old ID to the surviving session ID.
    aliases.add(record.sessionId);
  }
  const foldedById = new Map(foldedRefs.map((ref) => [ref.id, ref.idempotencyKey]));
  await changeQueue(record.userId, (records) => {
    if (
      !records.some(
        (item) => item.id === record.id && item.idempotencyKey === record.idempotencyKey,
      )
    )
      return { result: undefined };
    const remove = [record.id];
    const put: QueueRecord[] = [];
    for (const item of records) {
      if (item.id === record.id) continue;
      if (foldedById.get(item.id) === item.idempotencyKey) {
        remove.push(item.id);
        continue;
      }
      if (item.kind !== "stop" && item.kind !== "edit") continue;
      if (
        splitSession !== undefined &&
        record.kind === "stop" &&
        item.sessionId === record.sessionId
      ) {
        if (
          item.kind === "stop" &&
          (item.runId === splitSession.runId ||
            (item.runId !== null && item.runId !== record.runId))
        ) {
          put.push({ ...item, sessionId: splitSession.id });
          continue;
        }
        if (
          item.kind === "edit" &&
          item.status === "pending" &&
          item.createdAt > record.createdAt
        ) {
          put.push({ ...item, sessionId: splitSession.id });
          continue;
        }
      }
      if (
        record.kind === "stop" &&
        item.kind === "edit" &&
        item.status === "failed" &&
        item.sessionId === record.sessionId &&
        item.changes.endedAt === undefined
      ) {
        // A rejected start-time edit must not reopen an independently stopped run.
        const failure =
          item.failure?.overlap === undefined
            ? item.failure
            : {
                ...item.failure,
                overlap: {
                  ...item.failure.overlap,
                  attempted: { ...item.failure.overlap.attempted, endedAt: session.endedAt },
                },
              };
        put.push({
          ...item,
          baseEndedAt: session.endedAt,
          resume: false,
          sessionId: session.id,
          failure,
        });
        continue;
      }
      if (
        record.kind === "edit" &&
        record.resume &&
        item.kind === "stop" &&
        item.sessionId === record.sessionId &&
        item.runId === null
      ) {
        put.push({ ...item, sessionId: session.id, runId: session.runId });
        continue;
      }
      if (!aliases.has(item.sessionId)) continue;
      if (item.kind === "stop") {
        put.push({ ...item, sessionId: session.id, runId: item.runId ?? session.runId });
      } else {
        put.push({ ...item, sessionId: session.id });
      }
    }
    if (
      record.kind === "start" &&
      (record.note !== "" || record.noteEditedAt !== null) &&
      !put.some((item) => item.kind === "edit" && item.changes.note !== undefined)
    ) {
      const note: EditQueueRecord = {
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
      put.push(note);
    }
    return {
      result: undefined,
      remove,
      put,
      links: [...aliases].map((id) => ({ id, session })),
      confirmation: { record, change },
    };
  });
}

function foldStartForDelivery(
  record: StartQueueRecord,
  records: readonly QueueRecord[],
): { create: CreateQueueRecord; refs: FoldedRef[] } | undefined {
  let local: StartQueueRecord | CreateQueueRecord = record;
  const refs: FoldedRef[] = [];
  for (const item of pendingRecords(records)) {
    if (item.id === record.id || item.createdAt < record.createdAt) continue;
    const isTarget =
      (item.kind === "edit" || item.kind === "stop") && item.sessionId === record.localSessionId;
    if (!isTarget) {
      if (item.taskId === record.taskId && changesTaskTimeline(item)) break;
      continue;
    }
    local =
      item.kind === "edit"
        ? applyLocalEdit(local, item.changes, item.fieldEditedAt)
        : applyLocalEdit(local, { endedAt: endedAfterStart(local.startedAt, item.stoppedAt) }, {});
    refs.push({ id: item.id, idempotencyKey: item.idempotencyKey });
  }
  if (local.kind !== "create") return undefined;
  return {
    create: { ...local, idempotencyKey: record.idempotencyKey },
    refs,
  };
}

function foldLocalChanges(record: StartQueueRecord | CreateQueueRecord, records: QueueRecord[]) {
  let local = record;
  const remove: string[] = [];
  for (const item of records) {
    if (
      (item.kind === "edit" || item.kind === "stop") &&
      item.sessionId === record.localSessionId
    ) {
      local =
        item.kind === "edit"
          ? applyLocalEdit(local, item.changes, item.fieldEditedAt)
          : applyLocalEdit(
              local,
              { endedAt: endedAfterStart(local.startedAt, item.stoppedAt) },
              {},
            );
      remove.push(item.id);
    }
  }
  return { local, remove };
}

async function rejectRecord(
  record: QueueRecord,
  failure: QueueFailure,
  delivered: StartQueueRecord | CreateQueueRecord | undefined = undefined,
): Promise<void> {
  await changeQueue(record.userId, (records) => {
    if (
      !records.some(
        (item) => item.id === record.id && item.idempotencyKey === record.idempotencyKey,
      )
    )
      return { result: undefined };
    let remove: string[] = [];
    let rejected = record;
    if (record.kind === "start" || record.kind === "create") {
      const folded = foldLocalChanges(record, records);
      const local = folded.local;
      remove = folded.remove;
      if (
        remove.length > 0 &&
        failure.code !== "task_archived" &&
        failure.code !== "not_found" &&
        intervalChanged(delivered ?? record, local)
      ) {
        const retry: QueueRecord = {
          ...local,
          idempotencyKey: crypto.randomUUID(),
          status: "pending",
          attempted: false,
          retryAt: undefined,
          failure: undefined,
        };
        return { result: undefined, put: [retry], remove };
      }
      rejected = local;
    } else if (record.kind === "edit") {
      rejected = reconcileRejectedEdit(record, failure);
    }
    const failed: QueueRecord = { ...rejected, status: "failed", attempted: false, failure };
    return { result: undefined, put: [failed], remove };
  });
}

function intervalChanged(
  before: StartQueueRecord | CreateQueueRecord,
  after: StartQueueRecord | CreateQueueRecord,
): boolean {
  if (before.kind !== after.kind || before.startedAt !== after.startedAt) return true;
  return before.kind === "create" && after.kind === "create" && before.endedAt !== after.endedAt;
}

function reconcileRejectedEdit(record: EditQueueRecord, failure: QueueFailure): EditQueueRecord {
  const attempted = failure.overlap?.attempted;
  if (attempted === undefined) return record;
  const changes = { ...record.changes };
  const fieldEditedAt = { ...record.fieldEditedAt };
  let { baseStartedAt, baseEndedAt, resume } = record;
  if (changes.startedAt === undefined) {
    baseStartedAt = attempted.startedAt;
  } else if (Date.parse(changes.startedAt) !== Date.parse(attempted.startedAt)) {
    delete changes.startedAt;
    delete fieldEditedAt.startedAt;
    baseStartedAt = attempted.startedAt;
  }
  if (changes.endedAt === undefined && !resume) {
    baseEndedAt = attempted.endedAt;
  } else if (
    (changes.endedAt !== undefined &&
      (attempted.endedAt === null ||
        Date.parse(changes.endedAt) !== Date.parse(attempted.endedAt))) ||
    (resume && attempted.endedAt !== null)
  ) {
    delete changes.endedAt;
    delete fieldEditedAt.endedAt;
    resume = false;
    baseEndedAt = attempted.endedAt;
  }
  return { ...record, baseStartedAt, baseEndedAt, resume, changes, fieldEditedAt };
}

function classifyError(error: unknown): DeliveryStep {
  if (error instanceof api.NetworkError) return { kind: "temporary" };
  if (!(error instanceof api.HttpError)) return { kind: "temporary" };
  if (error.status === 401) return { kind: "unauthorized" };
  if (error.status === 429 || error.status >= 500) {
    return {
      kind: "temporary",
      retryAfterMs: error.retryAfterMs,
      rateLimited: error.status === 429,
    };
  }
  return {
    kind: "failed",
    failure: {
      code: error.code ?? "failed",
      fields: error.fields,
      ...(error.code === "overlap" &&
        error.overlap !== undefined && { overlap: error.overlap, sessionId: error.sessionId }),
    },
  };
}

function targetOf(record: QueueRecord): string {
  return record.kind === "start" || record.kind === "create"
    ? record.localSessionId
    : record.sessionId;
}
