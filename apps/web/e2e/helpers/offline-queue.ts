import { expect, type Locator, type Page } from "@playwright/test";
import { localInput, type AfternoonZone } from "./afternoon.ts";
import type { Session, Task } from "./api.ts";
import {
  expectPickerClosed,
  foundTasks,
  openPicker,
  startTimerButton,
  taskSearch,
} from "./picker.ts";
import { button, dialog, field, group, textOf } from "./ui.ts";

export type SessionWithDuration = Session & {
  durationSec: number;
};

export type TaskWithTotal = Task & {
  totalSec: number;
};

export type SessionPatch = {
  startedAt?: string;
  endedAt?: string;
  note?: string;
};

export type ManualSessionFormValues = {
  taskTitle: string;
  start: string;
  end: string;
  note?: string;
};

export type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
};

type PageFetchRequest = {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
};

type PageFetchResponse = {
  status: number;
  body: unknown;
};

export const STATUS_OFFLINE_EMPTY = "Нет соединения. Данные обновятся, когда сеть вернется.";
export const STATUS_OFFLINE_SAVED = "Нет соединения. Изменения сохранены на устройстве.";
export const STATUS_SENDING = "Отправляем изменения";
export const STATUS_RETRY = "Не удалось отправить изменения. Попробуем еще раз.";
export const STATUS_FAILED = "Не все изменения отправлены";
export const SYNC_TIMEOUT_MS = 10_000;

const ANY_QUEUE_STATUS = new RegExp(
  [STATUS_OFFLINE_EMPTY, STATUS_OFFLINE_SAVED, STATUS_SENDING, STATUS_RETRY, STATUS_FAILED]
    .map(escapeRegExp)
    .join("|"),
);

export function queueBanner(page: Page, text: string): Locator {
  return page.getByRole("status").filter({ hasText: text });
}

export async function expectQueueBanner(page: Page, text: string): Promise<void> {
  await expect(queueBanner(page, text)).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
}

export async function expectNoQueueBanner(page: Page): Promise<void> {
  await expect(page.getByRole("status").filter({ hasText: ANY_QUEUE_STATUS })).toHaveCount(0, {
    timeout: SYNC_TIMEOUT_MS,
  });
}

export async function expectPickerTasksLoaded(page: Page, ...taskTitles: string[]): Promise<void> {
  await openPicker(page);
  for (const title of taskTitles) {
    await taskSearch(page).fill(title);
    await expect(startTimerButton(foundTasks(page), title)).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expectPickerClosed(page);
}

export async function stopTaskTimer(page: Page, taskId: string): Promise<SessionWithDuration> {
  const { session } = await sendApi<{ session: SessionWithDuration }>(
    page,
    { method: "POST", path: `/api/tasks/${taskId}/stop` },
    200,
  );
  return session;
}

export async function editSessionById(
  page: Page,
  sessionId: string,
  changes: SessionPatch,
): Promise<SessionWithDuration> {
  const { session } = await sendApi<{ session: SessionWithDuration }>(
    page,
    { method: "PATCH", path: `/api/sessions/${sessionId}`, body: changes },
    200,
  );
  return session;
}

export async function unarchiveTask(page: Page, taskId: string): Promise<Task> {
  const { task } = await sendApi<{ task: Task }>(
    page,
    { method: "PATCH", path: `/api/tasks/${taskId}`, body: { archived: false } },
    200,
  );
  return task;
}

export async function deleteTaskById(page: Page, taskId: string): Promise<void> {
  await sendApi<null>(page, { method: "DELETE", path: `/api/tasks/${taskId}` }, 204);
}

export async function getTaskWithTotal(page: Page, taskId: string): Promise<TaskWithTotal> {
  const { task } = await sendApi<{ task: TaskWithTotal }>(
    page,
    { method: "GET", path: `/api/tasks/${taskId}` },
    200,
  );
  return task;
}

export async function getTaskSessionsWithDuration(
  page: Page,
  taskId: string,
): Promise<SessionWithDuration[]> {
  const { sessions } = await sendApi<{ sessions: SessionWithDuration[] }>(
    page,
    { method: "GET", path: `/api/tasks/${taskId}/sessions` },
    200,
  );
  return sessions;
}

export async function waitRealMs(ms: number): Promise<void> {
  const target = Date.now() + ms;
  await expect.poll(() => Date.now(), { timeout: ms + 5_000 }).toBeGreaterThanOrEqual(target);
}

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function selectTaskInSessionDialog(form: Locator, taskTitle: string): Promise<void> {
  const alreadySelected = form.getByRole("button", {
    name: new RegExp(`^Задача: ${escapeRegExp(taskTitle)}(?: ·|$)`),
  });
  if ((await alreadySelected.count()) > 0) return;

  await form.getByRole("button", { name: /^Задача: / }).click();
  const picker = form.getByRole("region", { name: "Выбор задачи", exact: true });
  await expect(picker).toBeVisible();
  await field(picker, "Поиск задач").fill(taskTitle);
  await button(group(picker, "Найдено"), `Выбрать задачу: ${taskTitle}`).click();
  await expect(picker).toBeHidden();
}

export async function addManualSessionOnHome(
  page: Page,
  zone: AfternoonZone,
  values: ManualSessionFormValues,
): Promise<void> {
  await button(page, "Добавить вручную").click();
  const form = dialog(page, "Новая сессия");
  await expect(form).toBeVisible();
  await selectTaskInSessionDialog(form, values.taskTitle);
  await field(form, "Начало").fill(localInput(zone, values.start));
  await field(form, "Конец").fill(localInput(zone, values.end));
  if (values.note !== undefined) await field(form, "Заметка").fill(values.note);
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
}

export function unsentDialog(page: Page): Locator {
  return dialog(page, "Неотправленные изменения");
}

export async function openUnsentDialog(page: Page): Promise<Locator> {
  const banner = queueBanner(page, STATUS_FAILED);
  await expect(banner).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  await button(banner, "Посмотреть").click();
  const modal = unsentDialog(page);
  await expect(modal).toBeVisible();
  return modal;
}

export function unsentItem(modal: Locator, taskTitle: string): Locator {
  const page = modal.page();
  return modal
    .getByRole("list")
    .getByRole("listitem")
    .filter({ has: textOf(page, taskTitle) })
    .filter({ has: button(page, "Отменить изменение") });
}

async function sendApi<Body>(
  page: Page,
  request: PageFetchRequest,
  expectedStatus: number,
): Promise<Body> {
  const response = await page.evaluate(fetchJson, request);
  expect(response.status, `${request.method} ${request.path}`).toBe(expectedStatus);
  return response.body as Body;
}

async function fetchJson({ method, path, body }: PageFetchRequest): Promise<PageFetchResponse> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const responseBody: unknown = response.status === 204 ? null : await response.json();
  return { status: response.status, body: responseBody };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
