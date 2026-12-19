import type { SessionFieldEditedAt, UpdateSessionBody } from "@stt/shared";
import type { CreateQueueRecord, StartQueueRecord } from "./types.ts";

export function applyLocalEdit(
  existing: StartQueueRecord | CreateQueueRecord,
  changes: Pick<UpdateSessionBody, "startedAt" | "endedAt" | "note">,
  fieldEditedAt: SessionFieldEditedAt,
): StartQueueRecord | CreateQueueRecord {
  const startedAt = changes.startedAt ?? existing.startedAt;
  const note = changes.note ?? existing.note;
  if (existing.kind === "create") {
    return {
      ...existing,
      startedAt,
      endedAt: changes.endedAt ?? existing.endedAt,
      note,
      idempotencyKey: crypto.randomUUID(),
    };
  }
  if (changes.endedAt !== undefined) {
    return {
      id: existing.id,
      userId: existing.userId,
      kind: "create",
      localSessionId: existing.localSessionId,
      taskId: existing.taskId,
      taskTitle: existing.taskTitle,
      projectId: existing.projectId,
      startedAt,
      endedAt: changes.endedAt,
      note,
      idempotencyKey: crypto.randomUUID(),
      createdAt: existing.createdAt,
      status: "pending",
    };
  }
  return {
    ...existing,
    startedAt,
    note,
    noteEditedAt: fieldEditedAt.note ?? existing.noteEditedAt,
    idempotencyKey: crypto.randomUUID(),
  };
}
