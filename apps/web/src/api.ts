import {
  availableNotionDatabasesResponse,
  hiddenGapsResponse,
  notionConnectionResponse,
  notionDatabaseResponse,
  notionPagesResponse,
  notionPropertiesResponse,
  projectResponse,
  projectsResponse,
  sessionOverlapSchema,
  sessionResponse,
  sessionsResponse,
  sessionsWithTaskResponse,
  syncStatusSchema,
  TASK_SESSIONS_MAX_LIMIT,
  taskResponse,
  tasksResponse,
  userResponse,
  type AddNotionDatabaseBody,
  type ArchivedFilter,
  type AvailableNotionDatabase,
  type CreateProjectBody,
  type CreateSessionBody,
  type CreateTaskBody,
  type LinkNotionPageBody,
  type DevLoginBody,
  type HiddenGap,
  type NotionConnection,
  type NotionDatabase,
  type NotionPage,
  type NotionDatabaseProperties,
  type Project,
  type Session,
  type SessionChange,
  type SessionOverlap,
  type SessionWithTask,
  type StartTimerBody,
  type StopSessionBody,
  type SyncStatus,
  type Task,
  type UpdateMeBody,
  type UpdateNotionDatabaseBody,
  type UpdateProjectBody,
  type UpdateSessionBody,
  type UpdateTaskBody,
  type User,
} from "@stt/shared";
import { z } from "zod";
import { markOffline, markOnline } from "./connection.ts";
import { rememberServerNow } from "./server-clock.ts";

const SERVER_NOW_HEADER = "X-Server-Now";
const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
const RETRY_AFTER_HEADER = "Retry-After";

let sessionOwner: string | null = null;
let onUnauthorized: (() => void) | undefined;

export function bindSession(userId: string | null, invalidate?: () => void): void {
  sessionOwner = userId;
  onUnauthorized = invalidate;
}

const healthResponse = z.object({
  env: z.string(),
  botUsername: z.string(),
  publisherName: z.string(),
  supportEmail: z.string(),
});

export type PublisherContacts = {
  publisherName: string;
  supportEmail: string;
};

const errorResponse = z.object({
  error: z.object({
    code: z.string(),
    details: z
      .object({
        fields: z.record(z.string(), z.string()).optional(),
        name: z.string().optional(),
        sessionId: z.string().optional(),
        overlap: sessionOverlapSchema.optional().catch(undefined),
      })
      .optional(),
  }),
});

type ErrorBody = {
  code: string | undefined;
  fields: string[];
  propertyName?: string;
  sessionId?: string;
  overlap?: SessionOverlap;
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly fields: string[] = [],
    readonly propertyName?: string,
    readonly retryAfterMs?: number,
    readonly overlap?: SessionOverlap,
    readonly sessionId?: string,
  ) {
    super(`Request failed with status ${status}`);
  }
}

export type RequestOptions = {
  idempotencyKey?: string;
  userId?: string;
  runId?: string | null;
};

export class NetworkError extends Error {
  constructor(cause: unknown) {
    super("Network request failed", { cause });
  }
}

export function isApiError(error: unknown, code: string): error is HttpError {
  return error instanceof HttpError && error.code === code;
}

export function isRetryableError(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    (error instanceof HttpError && (error.status === 429 || error.status >= 500))
  );
}

export function retryAt(error: unknown, delayMs = 1000): number {
  if (!isRetryableError(error)) throw error;
  return Date.now() + (error instanceof HttpError ? (error.retryAfterMs ?? delayMs) : delayMs);
}

export async function fetchEnvironment(): Promise<string> {
  return healthResponse.parse(await request("GET", "/api/health")).env;
}

export async function fetchBotUsername(): Promise<string> {
  return healthResponse.parse(await request("GET", "/api/health")).botUsername;
}

export async function fetchPublisherContacts(): Promise<PublisherContacts> {
  const { publisherName, supportEmail } = healthResponse.parse(await request("GET", "/api/health"));
  return { publisherName, supportEmail };
}

export async function fetchCurrentUser(): Promise<User | null> {
  try {
    return userResponse.parse(await request("GET", "/api/me")).user;
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) return null;
    throw error;
  }
}

export async function verifySession(userId: string): Promise<boolean> {
  try {
    const response = await send("HEAD", "/api/me", undefined, { userId });
    return response.ok;
  } catch {
    return false;
  }
}

export async function devLogin(body: DevLoginBody = {}): Promise<User> {
  return userResponse.parse(await request("POST", "/auth/dev-login", body)).user;
}

export async function updateMe(body: UpdateMeBody): Promise<User> {
  return userResponse.parse(await request("PATCH", "/api/me", body)).user;
}

export async function deleteAccount(): Promise<void> {
  await request("DELETE", "/api/me");
}

export async function logout(): Promise<void> {
  await request("POST", "/auth/logout");
}

export async function fetchProjects(archived: ArchivedFilter): Promise<Project[]> {
  const path = `/api/projects?${new URLSearchParams({ archived })}`;
  return projectsResponse.parse(await request("GET", path)).projects;
}

export async function createProject(body: CreateProjectBody): Promise<Project> {
  return projectResponse.parse(await request("POST", "/api/projects", body)).project;
}

export async function updateProject(id: string, body: UpdateProjectBody): Promise<Project> {
  return projectResponse.parse(await request("PATCH", `/api/projects/${id}`, body)).project;
}

export async function fetchTasks(archived: ArchivedFilter): Promise<Task[]> {
  const path = `/api/tasks?${new URLSearchParams({ archived })}`;
  return tasksResponse.parse(await request("GET", path)).tasks;
}

export async function createTask(body: CreateTaskBody): Promise<Task> {
  return taskResponse.parse(await request("POST", "/api/tasks", body)).task;
}

export async function fetchProject(id: string): Promise<Project> {
  return projectResponse.parse(await request("GET", `/api/projects/${id}`)).project;
}

export async function fetchTask(id: string): Promise<Task> {
  return taskResponse.parse(await request("GET", `/api/tasks/${id}`)).task;
}

export async function updateTask(id: string, body: UpdateTaskBody): Promise<Task> {
  return taskResponse.parse(await request("PATCH", `/api/tasks/${id}`, body)).task;
}

export async function deleteTask(id: string): Promise<void> {
  await request("DELETE", `/api/tasks/${id}`);
}

export async function fetchTaskSessions(taskId: string): Promise<Session[]> {
  const limit = String(TASK_SESSIONS_MAX_LIMIT);
  const path = `/api/tasks/${taskId}/sessions?${new URLSearchParams({ limit })}`;
  return sessionsResponse.parse(await request("GET", path)).sessions;
}

export async function createSession(
  taskId: string,
  body: CreateSessionBody,
  options?: RequestOptions,
): Promise<SessionChange> {
  const path = `/api/tasks/${taskId}/sessions`;
  return sessionResponse.parse(await request("POST", path, body, options));
}

export async function updateSession(
  id: string,
  body: UpdateSessionBody,
  options?: RequestOptions,
): Promise<SessionChange> {
  return sessionResponse.parse(await request("PATCH", `/api/sessions/${id}`, body, options));
}

export async function deleteSession(id: string): Promise<void> {
  await request("DELETE", `/api/sessions/${id}`);
}

export async function fetchActiveSessions(): Promise<SessionWithTask[]> {
  return sessionsWithTaskResponse.parse(await request("GET", "/api/timers/active")).sessions;
}

export async function fetchPeriodSessions(
  from: string,
  to: string,
  taskId?: string,
): Promise<SessionWithTask[]> {
  const query = new URLSearchParams({ from, to, overlap: "true" });
  if (taskId !== undefined) query.set("taskId", taskId);
  const path = `/api/sessions?${query}`;
  return sessionsWithTaskResponse.parse(await request("GET", path)).sessions;
}

export async function fetchHiddenGaps(from: string, to: string): Promise<HiddenGap[]> {
  const path = `/api/hidden-gaps?${new URLSearchParams({ from, to })}`;
  return hiddenGapsResponse.parse(await request("GET", path)).hiddenGaps;
}

export async function hideGap(gap: HiddenGap): Promise<void> {
  await request("POST", "/api/hidden-gaps", gap);
}

export async function stopSession(
  id: string,
  body?: StopSessionBody,
  options?: RequestOptions,
): Promise<SessionChange> {
  return sessionResponse.parse(await request("POST", `/api/sessions/${id}/stop`, body, options));
}

export async function startTimer(
  taskId: string,
  body?: StartTimerBody,
  options?: RequestOptions,
): Promise<SessionChange> {
  return sessionResponse.parse(await request("POST", `/api/tasks/${taskId}/start`, body, options));
}

export async function fetchNotionConnection(): Promise<NotionConnection | null> {
  return notionConnectionResponse.parse(await request("GET", "/api/notion/connection")).connection;
}

export async function checkNotionConnection(): Promise<NotionConnection | null> {
  const path = "/api/notion/connection/check";
  return notionConnectionResponse.parse(await request("POST", path)).connection;
}

export async function disconnectNotion(): Promise<void> {
  await request("DELETE", "/api/notion/connection");
}

export async function fetchAvailableNotionDatabases(): Promise<AvailableNotionDatabase[]> {
  const path = "/api/notion/available-databases";
  return availableNotionDatabasesResponse.parse(await request("GET", path)).databases;
}

export async function fetchNotionDatabaseProperties(
  dataSourceId: string,
): Promise<NotionDatabaseProperties> {
  const path = `/api/notion/available-databases/${encodeURIComponent(dataSourceId)}/properties`;
  return notionPropertiesResponse.parse(await request("GET", path));
}

export async function addNotionDatabase(body: AddNotionDatabaseBody): Promise<NotionDatabase> {
  const path = "/api/notion/databases";
  return notionDatabaseResponse.parse(await request("POST", path, body)).database;
}

export async function updateNotionDatabase(
  id: string,
  body: UpdateNotionDatabaseBody,
): Promise<NotionDatabase> {
  const path = `/api/notion/databases/${id}`;
  return notionDatabaseResponse.parse(await request("PATCH", path, body)).database;
}

export async function removeNotionDatabase(id: string): Promise<void> {
  await request("DELETE", `/api/notion/databases/${id}`);
}

export async function fetchSyncStatus(): Promise<SyncStatus> {
  return syncStatusSchema.parse(await request("GET", "/api/notion/sync"));
}

export async function retrySync(): Promise<void> {
  await request("POST", "/api/notion/sync/retry");
}

export type NotionPageSearch = {
  databaseId: string;
  q: string;
  includeCompleted: boolean;
};

export async function fetchNotionPages(search: NotionPageSearch): Promise<NotionPage[]> {
  const params = new URLSearchParams({
    databaseId: search.databaseId,
    q: search.q,
    includeCompleted: String(search.includeCompleted),
  });
  const path = `/api/notion/pages?${params.toString()}`;
  return notionPagesResponse.parse(await request("GET", path)).pages;
}

export async function linkNotionPage(pageId: string, body: LinkNotionPageBody): Promise<Task> {
  const path = `/api/notion/pages/${encodeURIComponent(pageId)}/link`;
  return taskResponse.parse(await request("POST", path, body)).task;
}

async function request(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<unknown> {
  const sentAtMs = Date.now();
  const owner = sessionOwner;
  const response = await send(method, path, body, options);
  rememberServerNow(response.headers.get(SERVER_NOW_HEADER), sentAtMs, Date.now());
  if (!response.ok) {
    const { code, fields, propertyName, overlap, sessionId } = await errorBody(response);
    const retryAfterMs = parseRetryAfterMs(response.headers.get(RETRY_AFTER_HEADER));
    throw new HttpError(
      response.status,
      code,
      fields,
      propertyName,
      retryAfterMs,
      overlap,
      sessionId,
    );
  }
  if (response.status === 204) return null;
  try {
    return await response.json();
  } catch (error) {
    if (owner !== sessionOwner) throw new HttpError(401, "unauthorized");
    // The server may have committed the change before the response body was interrupted.
    if (options?.idempotencyKey !== undefined) throw new NetworkError(error);
    throw error;
  }
}

async function send(
  method: string,
  path: string,
  body: unknown,
  options?: RequestOptions,
): Promise<Response> {
  const headers: Record<string, string> = {};
  const userId = options?.userId ?? sessionOwner;
  if (userId !== sessionOwner) throw new HttpError(401, "unauthorized");
  if (userId !== null && path.startsWith("/api/")) headers["X-STT-User-Id"] = userId;
  if (options?.runId) headers["X-STT-Run-Id"] = options.runId;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (options?.idempotencyKey !== undefined) {
    headers[IDEMPOTENCY_KEY_HEADER] = options.idempotencyKey;
  }
  try {
    const response = await fetch(path, {
      method,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (userId !== null && sessionOwner !== userId) throw new HttpError(401, "unauthorized");
    if (response.status === 401 && userId !== null) onUnauthorized?.();
    markOnline();
    return response;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (userId !== sessionOwner) throw new HttpError(401, "unauthorized");
    markOffline();
    throw new NetworkError(error);
  }
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

async function errorBody(response: Response): Promise<ErrorBody> {
  const parsed = errorResponse.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) return { code: undefined, fields: [] };
  const { code, details } = parsed.data.error;
  return {
    code,
    fields: Object.keys(details?.fields ?? {}),
    propertyName: details?.name,
    sessionId: details?.sessionId,
    overlap: details?.overlap,
  };
}
