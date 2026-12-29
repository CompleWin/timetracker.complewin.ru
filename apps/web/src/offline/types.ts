import type {
  DayRange,
  HiddenGap,
  Project,
  Session,
  SessionFieldEditedAt,
  SessionOverlap,
  SessionWithTask,
  Task,
  User,
} from "@stt/shared";

export const LOCAL_ID_PREFIX = "local:";

export function isLocalId(id: string): boolean {
  return id.startsWith(LOCAL_ID_PREFIX);
}

export class StorageWriteError extends Error {
  constructor(cause?: unknown) {
    super("Failed to persist offline data", { cause });
  }
}

export type QueueStatus = "pending" | "failed";

export type QueueFailure = {
  code: string;
  fields: string[];
  sessionId?: string;
  overlap?: SessionOverlap;
};

type QueueRecordBase = {
  id: string;
  userId: string;
  taskId: string;
  taskTitle: string;
  projectId: string | null;
  idempotencyKey: string;
  createdAt: number;
  status: QueueStatus;
  failure?: QueueFailure;
  attempted?: boolean;
  retryAt?: number;
};

export type StartQueueRecord = QueueRecordBase & {
  kind: "start";
  localSessionId: string;
  startedAt: string;
  note: string;
  noteEditedAt: string | null;
};

export type CreateQueueRecord = QueueRecordBase & {
  kind: "create";
  localSessionId: string;
  startedAt: string;
  endedAt: string;
  note: string;
};

export type StopQueueRecord = QueueRecordBase & {
  kind: "stop";
  sessionId: string;
  runId: string | null;
  startedAt: string;
  stoppedAt: string;
  note: string;
};

export type EditQueueRecord = QueueRecordBase & {
  kind: "edit";
  sessionId: string;
  replaceSessionIds?: string[];
  resume?: boolean;
  baseStartedAt: string;
  baseEndedAt: string | null;
  baseNote: string;
  changes: {
    startedAt?: string;
    endedAt?: string;
    note?: string;
  };
  fieldEditedAt: SessionFieldEditedAt;
};

export type QueueRecord = StartQueueRecord | CreateQueueRecord | StopQueueRecord | EditQueueRecord;

export function changesTaskTimeline(record: QueueRecord): boolean {
  if (record.kind !== "edit") return true;
  return (
    record.changes.startedAt !== undefined ||
    record.changes.endedAt !== undefined ||
    record.resume === true ||
    (record.replaceSessionIds?.length ?? 0) > 0
  );
}

export type HomeDaySnapshot = {
  day: DayRange;
  isPast: boolean;
  from: string;
  to: string;
  weekSessions: SessionWithTask[];
  todaySessions: SessionWithTask[];
  hiddenGaps: HiddenGap[];
  updatedAt?: number;
};

export type TaskDetailSnapshot = {
  task: Task;
  project: Project | null;
  sessions: Session[];
  periodSessions: SessionWithTask[];
  updatedAt: number;
};

export type UserSnapshot = {
  userId: string;
  lastConfirmation?: string;
  user: User;
  clockOffsetMs: number;
  projects: Project[];
  tasks: Task[];
  activeSessions: SessionWithTask[];
  overviewUpdatedAt?: number;
  lastDay: HomeDaySnapshot | null;
  taskDetails: Record<string, TaskDetailSnapshot>;
  updatedAt: number;
};
