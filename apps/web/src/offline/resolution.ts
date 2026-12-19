import { mergeSessionConflict, type SessionFieldEditedAt } from "@stt/shared";
import * as api from "../api.ts";
import type { EditedSession } from "../session-form.ts";
import { applyLocalEdit } from "./local-edit.ts";
import type { UnsentItemView } from "./projection.ts";
import type { EditQueueRecord, QueueRecord } from "./types.ts";

export type Resolution =
  | { kind: "merge" | "device" | "discard" | "retry" | "restore" }
  | { kind: "manual"; session: EditedSession };

export async function restoreTask(taskId: string): Promise<void> {
  const task = await api.fetchTask(taskId);
  if (task.projectId !== null) {
    const project = await api.fetchProject(task.projectId);
    if (project.archived) await api.updateProject(project.id, { archived: false });
  }
  if (task.archived) await api.updateTask(task.id, { archived: false });
}

export function resolvedRecord(item: UnsentItemView, action: Resolution, now: string): QueueRecord {
  const record = item.record;
  const pending = {
    id: record.id,
    userId: record.userId,
    taskId: record.taskId,
    taskTitle: item.taskTitle,
    projectId: record.projectId,
    createdAt: record.createdAt,
    idempotencyKey: crypto.randomUUID(),
    status: "pending" as const,
    attempted: false,
    retryAt: undefined,
    failure: undefined,
  };
  if (action.kind === "restore" || action.kind === "retry") return { ...record, ...pending };

  const local = record.kind === "create" || record.kind === "start";
  if (action.kind === "manual" && local) {
    const { startedAt, endedAt, note } = action.session;
    return {
      ...applyLocalEdit(
        record,
        { startedAt, endedAt: endedAt ?? undefined, note },
        { note: note !== record.note ? now : undefined },
      ),
      ...pending,
    };
  }
  const journal = item.overlap?.conflictingSession;
  const attempted = item.overlap?.attempted;
  const conflictId = record.failure?.sessionId;
  const base =
    record.kind === "edit"
      ? {
          startedAt:
            record.changes.startedAt === undefined && attempted
              ? attempted.startedAt
              : record.baseStartedAt,
          endedAt:
            record.changes.endedAt === undefined && !record.resume && attempted
              ? attempted.endedAt
              : record.baseEndedAt,
          note: record.changes.note === undefined ? item.note : record.baseNote,
        }
      : record.kind === "stop"
        ? { ...record, endedAt: null }
        : journal;
  const sessionId = local ? conflictId : record.sessionId;
  if (!base || !sessionId || (action.kind !== "manual" && (!journal || !conflictId))) {
    throw new Error("Missing session for conflict resolution");
  }
  const target: EditQueueRecord = {
    ...pending,
    kind: "edit",
    sessionId,
    baseStartedAt: base.startedAt,
    baseEndedAt: base.endedAt,
    baseNote: base.note,
    changes: {},
    fieldEditedAt: {},
  };
  if (action.kind === "manual") {
    const { startedAt, endedAt, note } = action.session;
    const changes = record.kind === "edit" ? { ...record.changes } : {};
    const stamps: SessionFieldEditedAt = record.kind === "edit" ? { ...record.fieldEditedAt } : {};
    if (startedAt !== item.startedAt) {
      changes.startedAt = startedAt;
      stamps.startedAt = now;
    }
    if (endedAt !== null && (endedAt !== item.endedAt || record.kind === "stop")) {
      changes.endedAt = endedAt;
      stamps.endedAt = now;
    }
    if (note !== item.note) {
      changes.note = note;
      stamps.note = now;
    }
    const resume = endedAt === null && base.endedAt !== null;
    if (resume) stamps.endedAt = now;
    return {
      ...target,
      changes,
      fieldEditedAt: stamps,
      resume,
    };
  }

  const result = action.kind === "merge" && journal ? mergeSessionConflict(item, journal) : item;
  const { startedAt, endedAt, note } = result;
  const resume = endedAt === null && base.endedAt !== null;
  if (local) {
    return {
      ...target,
      changes: { startedAt, endedAt: endedAt ?? undefined, note },
      fieldEditedAt: { startedAt: now, endedAt: now, note: now },
      resume,
    };
  }
  const changes: EditQueueRecord["changes"] = {};
  const stamps: SessionFieldEditedAt = {};
  const edited = record.kind === "edit" ? record.changes : undefined;
  if (startedAt !== base.startedAt || edited?.startedAt !== undefined) {
    changes.startedAt = startedAt;
    stamps.startedAt = now;
  }
  if (endedAt !== null && (endedAt !== base.endedAt || edited?.endedAt !== undefined)) {
    changes.endedAt = endedAt;
    stamps.endedAt = now;
  }
  if (resume) stamps.endedAt = now;
  if (note !== item.note || edited?.note !== undefined) {
    changes.note = note;
    stamps.note = now;
  }
  if (Object.keys(changes).length === 0 && !resume) {
    changes.startedAt = startedAt;
    stamps.startedAt = now;
  }
  return {
    ...target,
    changes,
    fieldEditedAt: stamps,
    resume,
    replaceSessionIds: conflictId
      ? [...(record.kind === "edit" ? (record.replaceSessionIds ?? []) : []), conflictId]
      : undefined,
  };
}

export function dependentIds(records: readonly QueueRecord[], root: QueueRecord): string[] {
  if (root.kind !== "start" && root.kind !== "create") return [root.id];
  return records
    .filter(
      (item) =>
        item.id === root.id ||
        ((item.kind === "stop" || item.kind === "edit") && item.sessionId === root.localSessionId),
    )
    .map((item) => item.id);
}
