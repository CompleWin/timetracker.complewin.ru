import {
  NO_PROJECT,
  titleMatches,
  type ArchivedFilter,
  type Task,
  type TaskListQuery,
  type UpdateTaskBody,
} from "@stt/shared";
import { and, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { archivedAtAfter } from "../db/archive.ts";
import type { Database } from "../db/client.ts";
import { sortByName } from "../db/order.ts";
import { projects, tasks, timeEntries, timerRuns, users } from "../db/schema.ts";
import { notFound, taskArchived, validationError } from "../http/errors.ts";
import { rememberDeletedNotionPage } from "../notion/deleted-pages.ts";
import { isActiveProject } from "../projects/projects.ts";
import { enqueueTasks } from "../sync/outbox.ts";
import { createPageTask, type TaskPageLink } from "../sync/page-links.ts";
import { IDLE_TIMER, stopTaskEntries, taskTimers, type TaskTimer } from "../timers/time-entries.ts";

type TaskRow = typeof tasks.$inferSelect;

export type NewTask = {
  title: string;
  projectId: string | null;
};

const activityConditions: Record<ArchivedFilter, SQL | undefined> = {
  false: and(isNull(tasks.archivedAt), isNull(projects.archivedAt)),
  true: or(isNotNull(tasks.archivedAt), isNotNull(projects.archivedAt)),
  all: undefined,
};

export async function listTasks(
  db: Database,
  userId: string,
  { projectId, archived, q }: TaskListQuery,
  now: Date,
): Promise<Task[]> {
  const [rows, timers] = await Promise.all([
    db
      .select({ task: tasks })
      .from(tasks)
      .leftJoin(projects, eq(tasks.projectId, projects.id))
      .where(
        and(eq(tasks.userId, userId), projectCondition(projectId), activityConditions[archived]),
      )
      .then((joined) => joined.map(({ task }) => task)),
    taskTimers(db, userId, now),
  ]);
  const found = q === undefined ? rows : rows.filter((row) => titleMatches(row.title, q));
  return sortByName(found, (row) => row.title).map((row) =>
    toTask(row, timers.get(row.id) ?? IDLE_TIMER),
  );
}

export async function getTask(db: Database, userId: string, id: string, now: Date): Promise<Task> {
  return withTimer(db, await requireTask(db, userId, id), now);
}

export async function createTask(
  db: Database,
  userId: string,
  task: NewTask,
  now: Date,
  page?: TaskPageLink,
): Promise<Task> {
  await ensureProjectUsable(db, userId, task.projectId);
  const values = { id: crypto.randomUUID(), userId, ...task, createdAt: now, updatedAt: now };
  const row =
    page === undefined
      ? (await db.insert(tasks).values(values).returning())[0]
      : await createPageTask(db, { ...values, ...page });
  if (row === undefined) throw new Error(`Task "${task.title}" was not created`);
  await enqueueTasks(db, userId, [row.id], now);
  return toTask(row, IDLE_TIMER);
}

export async function updateTask(
  db: Database,
  userId: string,
  id: string,
  changes: UpdateTaskBody,
  now: Date,
): Promise<Task> {
  const current = await requireTask(db, userId, id);
  await ensureProjectUsable(db, userId, changes.projectId);
  const stopped = changes.archived === true ? await stopTaskEntries(db, userId, id, now) : [];
  const projectChangedAt = changedAt(current.projectId, changes.projectId, now);
  const updateStatement = db
    .update(tasks)
    .set({
      title: changes.title,
      projectId: changes.projectId,
      pinned: changes.pinned,
      notionBlockPosition: changes.notionBlockPosition,
      titleChangedAt: changedAt(current.title, changes.title, now),
      projectChangedAt,
      notionDefaultProject: projectChangedAt === undefined ? undefined : false,
      archivedAt: archivedAtAfter(current.archivedAt, changes.archived, now),
      updatedAt: now,
    })
    .where(and(eq(tasks.userId, userId), eq(tasks.id, id)))
    .returning();
  const [row] =
    changes.archived === true
      ? (
          await db.batch([
            db
              .update(users)
              .set({ timerRevision: sql`${users.timerRevision} + 1` })
              .where(eq(users.id, userId)),
            updateStatement,
          ])
        )[1]
      : await updateStatement;
  if (row === undefined) throw notFound();
  if (changesNotionPage(changes) || stopped.length > 0) await enqueueTasks(db, userId, [id], now);
  return withTimer(db, row, now);
}

export async function deleteTask(db: Database, userId: string, id: string): Promise<void> {
  const [, , , , removed] = await db.batch([
    db
      .update(users)
      .set({ timerRevision: sql`${users.timerRevision} + 1` })
      .where(eq(users.id, userId)),
    rememberDeletedNotionPage(db, userId, id),
    db.delete(timerRuns).where(and(eq(timerRuns.userId, userId), eq(timerRuns.taskId, id))),
    db.delete(timeEntries).where(and(eq(timeEntries.userId, userId), eq(timeEntries.taskId, id))),
    db
      .delete(tasks)
      .where(and(eq(tasks.userId, userId), eq(tasks.id, id)))
      .returning({ id: tasks.id }),
  ]);
  if (removed.length === 0) throw notFound();
}

export async function requireTask(db: Database, userId: string, id: string): Promise<TaskRow> {
  const row = await db.query.tasks.findFirst({
    where: and(eq(tasks.id, id), eq(tasks.userId, userId)),
  });
  if (row === undefined) throw notFound();
  return row;
}

export async function requireActiveTask(db: Database, userId: string, id: string): Promise<void> {
  const [row] = await db
    .select({ archivedAt: tasks.archivedAt, projectArchivedAt: projects.archivedAt })
    .from(tasks)
    .leftJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.id, id), eq(tasks.userId, userId)));
  if (row === undefined) throw notFound();
  if (row.archivedAt !== null || row.projectArchivedAt !== null) throw taskArchived();
}

function changedAt<Value>(current: Value, next: Value | undefined, now: Date): Date | undefined {
  return next === undefined || next === current ? undefined : now;
}

function changesNotionPage({ title, projectId, notionBlockPosition }: UpdateTaskBody): boolean {
  return title !== undefined || projectId !== undefined || notionBlockPosition !== undefined;
}

function projectCondition(projectId: string | undefined): SQL | undefined {
  if (projectId === undefined) return undefined;
  return projectId === NO_PROJECT ? isNull(tasks.projectId) : eq(tasks.projectId, projectId);
}

async function ensureProjectUsable(
  db: Database,
  userId: string,
  projectId: string | null | undefined,
): Promise<void> {
  if (projectId === null || projectId === undefined) return;
  if (!(await isActiveProject(db, userId, projectId))) {
    throw validationError({ projectId: "Expected an own active project" });
  }
}

async function withTimer(db: Database, row: TaskRow, now: Date): Promise<Task> {
  const timers = await taskTimers(db, row.userId, now, row.id);
  return toTask(row, timers.get(row.id) ?? IDLE_TIMER);
}

function toTask(row: TaskRow, timer: TaskTimer): Task {
  return {
    id: row.id,
    projectId: row.projectId,
    title: row.title,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    pinned: row.pinned,
    notionPageUrl: row.notionPageUrl,
    notionDatabaseId: row.notionDatabaseId,
    notionBlockPosition: row.notionBlockPosition,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...timer,
  };
}
