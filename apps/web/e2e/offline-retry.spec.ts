import { expect, test, type BrowserContext, type Locator, type Route } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localInput,
  localIso,
  loginInZone,
} from "./helpers/afternoon.ts";
import { activeTimers, createTask, startTimer } from "./helpers/api.ts";
import {
  addManualSessionOnHome,
  expectNoQueueBanner,
  expectPickerTasksLoaded,
  expectQueueBanner,
  getTaskSessionsWithDuration,
  STATUS_OFFLINE_SAVED,
  STATUS_RETRY,
  SYNC_TIMEOUT_MS,
} from "./helpers/offline-queue.ts";
import { startFromPicker, startTimerButton, stopTimerButton } from "./helpers/picker.ts";
import { openTaskPage } from "./helpers/task-page.ts";
import { sessionBlock } from "./helpers/timeline.ts";
import { button, dialog, field, island, region, runningNow, textOf } from "./helpers/ui.ts";

const ZONE = afternoonZone();
const RETRY_DELAY_SEC = 2;

test.use({ timezoneId: ZONE.timezoneId, serviceWorkers: "block" });

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

async function retryResponse(route: Route, status: 429 | 503, seconds: number): Promise<void> {
  await route.fulfill({
    status,
    headers: { "retry-after": String(seconds), "x-server-now": new Date().toISOString() },
    json: {
      error: { code: status === 429 ? "rate_limited" : "internal_error", message: "Retry later" },
    },
  });
}

async function failFirst(
  context: BrowserContext,
  paths: string[],
  method: "POST" | "PATCH",
  status: 429 | 503,
  seconds = RETRY_DELAY_SEC,
) {
  const attempts: number[] = [];
  let deadline = 0;
  await context.route(
    (url) => paths.includes(url.pathname),
    async (route) => {
      if (route.request().method() !== method) {
        await route.continue();
        return;
      }
      attempts.push(Date.now());
      if (attempts.length === 1) {
        deadline = Date.now() + seconds * 1_000;
        await retryResponse(route, status, seconds);
        return;
      }
      await route.continue();
    },
  );
  return {
    deadline: () => deadline,
    async expectOneRetry() {
      await expect.poll(() => attempts.length, { timeout: SYNC_TIMEOUT_MS }).toBe(2);
      expect(attempts[1]).toBeGreaterThanOrEqual(deadline);
    },
  };
}

async function fillManualSession(form: Locator, note: string): Promise<void> {
  await field(form, "Начало").fill(localInput(ZONE, "09:00"));
  await field(form, "Конец").fill(localInput(ZONE, "09:30"));
  await field(form, "Заметка").fill(note);
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
}

for (const location of ["главная", "страница задачи"] as const) {
  const home = location === "главная";
  const status = home ? 429 : 503;

  test(`19. ${location}: запуск после ${status} автоматически повторяется один раз`, async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    if (home) {
      await page.goto("/");
      await expectPickerTasksLoaded(page, task.title);
      await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    } else {
      await openTaskPage(page, task);
    }
    const retry = await failFirst(context, [`/api/tasks/${task.id}/start`], "POST", status);
    if (home) await startFromPicker(page, task.title);
    else await startTimerButton(page, task.title).click();

    await expectQueueBanner(page, STATUS_RETRY);
    await expect(stopTimerButton(page, task.title)).toBeVisible();
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([{ endedAt: null }]);
    await retry.expectOneRetry();
  });

  test(`19. ${location}: остановка после ${status} автоматически повторяется один раз`, async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    const running = await startTimer(page, task.id);
    if (home) await page.goto("/");
    else await openTaskPage(page, task);
    const stop = stopTimerButton(home ? runningNow(page) : page, task.title);
    await expect(stop).toBeVisible();
    const retry = await failFirst(
      context,
      [`/api/sessions/${running.id}/stop`, `/api/tasks/${task.id}/stop`],
      "POST",
      status,
    );

    await stop.click();
    await expectQueueBanner(page, STATUS_RETRY);
    await expect(stop).toBeHidden();
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
      { id: running.id, endedAt: expect.any(String) },
    ]);
    await retry.expectOneRetry();
  });

  test(`19. ${location}: ручная сессия после ${status} автоматически сохраняется один раз`, async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    if (home) {
      await page.goto("/");
      await expectPickerTasksLoaded(page, task.title);
      await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    } else {
      await openTaskPage(page, task);
      await expect(button(page, "Добавить сессию")).toBeEnabled();
    }
    const retry = await failFirst(context, [`/api/tasks/${task.id}/sessions`], "POST", status);
    if (home) {
      await addManualSessionOnHome(page, ZONE, {
        taskTitle: task.title,
        start: "09:00",
        end: "09:30",
        note: "Ручной ввод",
      });
    } else {
      await button(page, "Добавить сессию").click();
      await fillManualSession(dialog(page, "Новая сессия"), "Ручной ввод");
    }

    await expectQueueBanner(page, STATUS_RETRY);
    if (home) await expect(sessionBlock(page, task.title, "09:00–09:30")).toBeVisible();
    else await expect(textOf(page, "Ручной ввод")).toBeVisible();
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
      { durationSec: 1_800, note: "Ручной ввод" },
    ]);
    await retry.expectOneRetry();
  });

  test(`19. ${location}: правка сессии после ${status} автоматически сохраняется один раз`, async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    const original = await addLocalSession(page, ZONE, task.id, { start: "09:00", end: "09:30" });
    if (home) await page.goto("/");
    else await openTaskPage(page, task);
    const date = localDateRu(ZONE, localIso(ZONE, "09:00"));
    const row = home
      ? sessionBlock(page, task.title, "09:00–09:30")
      : button(page, `Изменить сессию ${date} 09:00–09:30`);
    await expect(row).toBeVisible();
    const retry = await failFirst(context, [`/api/sessions/${original.id}`], "PATCH", status);
    await row.click();
    const form = dialog(page, "Сессия");
    await field(form, "Конец").fill(localInput(ZONE, "09:40"));
    await field(form, "Заметка").fill("Итог");
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();

    await expectQueueBanner(page, STATUS_RETRY);
    const editedRow = home
      ? sessionBlock(page, task.title, "09:00–09:40")
      : button(page, `Изменить сессию ${date} 09:00–09:40`);
    await expect(editedRow).toBeVisible();
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
      { id: original.id, durationSec: 2_400, note: "Итог" },
    ]);
    await retry.expectOneRetry();
  });
}

test("19. «Остановить все» повторяет только запрос с временной ошибкой", async ({
  page,
  context,
}) => {
  const tasks = await Promise.all([
    createTask(page, { title: "Anki" }),
    createTask(page, { title: "Бег" }),
    createTask(page, { title: "Чтение" }),
  ]);
  const paths = new Map<string, string>();
  for (const task of tasks) {
    const session = await startTimer(page, task.id);
    paths.set(`/api/tasks/${task.id}/stop`, task.id);
    paths.set(`/api/sessions/${session.id}/stop`, task.id);
  }
  await page.goto("/");
  const active = region(page, "Сейчас идут · 3");
  for (const task of tasks) await expect(stopTimerButton(active, task.title)).toBeVisible();

  const attempts: string[] = [];
  const successes: string[] = [];
  const successfulBeforeRetry: string[] = [];
  let failedTask: string | undefined;
  await context.route(
    (url) => paths.has(url.pathname),
    async (route) => {
      const taskId = paths.get(new URL(route.request().url()).pathname);
      if (taskId === undefined || route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      attempts.push(taskId);
      if (failedTask === undefined) {
        failedTask = taskId;
        await retryResponse(route, 503, 3);
        return;
      }
      if (taskId === failedTask) successfulBeforeRetry.push(...successes);
      const response = await route.fetch();
      if (response.ok()) successes.push(taskId);
      await route.fulfill({ response });
    },
  );

  await button(active, "Остановить все").click();
  await expectQueueBanner(page, STATUS_RETRY);
  await expect.poll(() => successes.length, { timeout: SYNC_TIMEOUT_MS }).toBe(3);
  await expectNoQueueBanner(page);
  expect(attempts).toHaveLength(4);
  for (const task of tasks) {
    expect(attempts.filter((id) => id === task.id)).toHaveLength(task.id === failedTask ? 2 : 1);
  }
  expect(successfulBeforeRetry.toSorted()).toEqual(
    tasks
      .map((task) => task.id)
      .filter((id) => id !== failedTask)
      .toSorted(),
  );
  expect(await activeTimers(page)).toEqual([]);
});

test("22. перезагрузка сохраняет паузу Retry-After и очередь отправляется один раз", async ({
  page,
  context,
}) => {
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, { taskTitle: task.title, start: "09:00", end: "09:30" });
  await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

  const retry = await failFirst(context, [`/api/tasks/${task.id}/sessions`], "POST", 429, 5);
  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_RETRY);
  expect(Date.now()).toBeLessThan(retry.deadline());
  await page.reload();
  await expect(sessionBlock(page, task.title, "09:00–09:30")).toBeVisible();
  expect(Date.now()).toBeLessThan(retry.deadline());
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([{ durationSec: 1_800 }]);
  await retry.expectOneRetry();
});
