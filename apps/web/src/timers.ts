import {
  elapsedSec,
  type Session,
  type SessionChange,
  type SessionWithTask,
  type Task,
} from "@stt/shared";
import * as api from "./api.ts";
import { isOnline } from "./connection.ts";
import { isLocalId, StorageWriteError, type QueueRecord } from "./offline/types.ts";
import { serverNowMs } from "./server-clock.ts";
import { useOfflineStore } from "./stores/offline.ts";

const CONFLICT_STATUS = 409;

export function sessionsByTask(sessions: SessionWithTask[]): Map<string, SessionWithTask> {
  return new Map(sessions.map((session) => [session.taskId, session]));
}

export function liveTotalSec(totalSec: number, running: Session[], nowMs: number): number {
  return running.reduce((sum, session) => sum + secondsSinceLoaded(session, nowMs), totalSec);
}

export async function changeTimer(change: () => Promise<unknown>): Promise<void> {
  try {
    await change();
  } catch (error) {
    if (!(error instanceof api.HttpError && error.status === CONFLICT_STATUS)) throw error;
  }
}

export async function startTaskTimer(task: Task, activeCount: number): Promise<void> {
  const offline = useOfflineStore();
  const startedAt = new Date(serverNowMs()).toISOString();
  await persistTimerAction(async () => {
    if (!isOnline.value || offline.hasPendingSessionChange(task.id)) {
      await offline.enqueueStart(task, startedAt, activeCount);
      return;
    }
    const idempotencyKey = crypto.randomUUID();
    let change: SessionChange;
    try {
      change = await api.startTimer(task.id, undefined, { idempotencyKey });
    } catch (error) {
      await offline.enqueueStart(task, startedAt, activeCount, {
        idempotencyKey,
        retryAt: api.retryAt(error),
        attempted: !(error instanceof api.HttpError && error.status === 429),
      });
      return;
    }
    await offline.confirmDirectChange({
      record: {
        kind: "start",
        taskTitle: task.title,
        projectId: task.projectId,
        idempotencyKey,
      },
      change,
    });
  });
}

function shouldQueueStop(session: SessionWithTask, pending: readonly QueueRecord[]): boolean {
  return (
    !isOnline.value ||
    isLocalId(session.id) ||
    pending.some(
      (item) => item.kind === "edit" && item.resume === true && item.sessionId === session.id,
    )
  );
}

export async function stopTimers(sessions: SessionWithTask[]): Promise<void> {
  const offline = useOfflineStore();
  const stoppedAt = new Date(serverNowMs()).toISOString();
  await persistTimerAction(async () => {
    const queued = sessions.filter((session) => shouldQueueStop(session, offline.pending));
    const direct = sessions.filter((session) => !shouldQueueStop(session, offline.pending));
    await Promise.all([
      ...(queued.length > 0 ? [offline.enqueueStopAll(queued, stoppedAt)] : []),
      ...direct.map(async (session) => {
        await offline.flushNoteFor(session.id);
        const idempotencyKey = crypto.randomUUID();
        let change: SessionChange | undefined;
        try {
          await changeTimer(async () => {
            change = await api.stopSession(session.id, undefined, {
              idempotencyKey,
              runId: session.runId,
            });
          });
        } catch (error) {
          await offline.enqueueStopAll([session], stoppedAt, {
            idempotencyKey,
            retryAt: api.retryAt(error),
          });
          return;
        }
        if (change !== undefined) {
          await offline.confirmDirectChange({
            record: {
              kind: "stop",
              sessionId: session.id,
              taskTitle: session.task.title,
              projectId: session.task.projectId,
              idempotencyKey,
            },
            change,
          });
        }
      }),
    ]);
  });
}

async function persistTimerAction(action: () => Promise<void>): Promise<void> {
  const offline = useOfflineStore();
  try {
    await action();
  } catch (error) {
    if (!(error instanceof StorageWriteError)) throw error;
    offline.reportStorageError();
  }
}

function secondsSinceLoaded(session: Session, nowMs: number): number {
  return Math.max(0, elapsedSec(session.startedAt, nowMs) - session.durationSec);
}
