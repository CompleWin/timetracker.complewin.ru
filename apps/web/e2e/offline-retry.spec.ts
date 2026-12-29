import { expect, test, type BrowserContext, type Locator, type Route } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localInput,
  localIso,
  localTime,
  loginInZone,
} from "./helpers/afternoon.ts";
import { activeTimers, addSession, createTask, listTasks, startTimer } from "./helpers/api.ts";
import {
  addManualSessionOnHome,
  deferred,
  editSessionById,
  expectNoQueueBanner,
  expectPickerTasksLoaded,
  expectQueueBanner,
  getTaskSessionsWithDuration,
  selectTaskInSessionDialog,
  STATUS_OFFLINE_SAVED,
  STATUS_RETRY,
  STATUS_SENDING,
  stopTaskTimer,
  SYNC_TIMEOUT_MS,
} from "./helpers/offline-queue.ts";
import {
  createTaskInDialog,
  searchTasks,
  startFromPicker,
  startTimerButton,
  stopTimerButton,
} from "./helpers/picker.ts";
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
  paths: string[] | RegExp,
  method: "POST" | "PATCH",
  status: 429 | 503,
  seconds = RETRY_DELAY_SEC,
) {
  const attempts: number[] = [];
  let deadline = 0;
  await context.route(
    (url) => (paths instanceof RegExp ? paths.test(url.pathname) : paths.includes(url.pathname)),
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

for (const source of ["поиск", "диалог"] as const) {
  test(`19. ${source}: после создания задачи и 503 повторяется только запуск`, async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    const retry = await failFirst(context, /^\/api\/tasks\/[^/]+\/start$/, "POST", 503);
    if (source === "поиск") {
      await searchTasks(page, "Anki");
      await button(page, "Создать «Anki»").click();
    } else {
      await createTaskInDialog(page, "Anki", "Без проекта");
    }
    await expectQueueBanner(page, STATUS_RETRY);
    await expect(stopTimerButton(runningNow(page), "Anki")).toBeVisible();
    await retry.expectOneRetry();
    await expectNoQueueBanner(page);
    const tasks = await listTasks(page);
    expect(tasks).toMatchObject([{ title: "Anki" }]);
    expect(await activeTimers(page)).toMatchObject([{ taskId: tasks[0]?.id }]);
  });
}

test("4. изменение конца первой сессии после сдвига второй сохраняет обе сессии и 149 минут", async ({
  page,
  context,
}) => {
  const task = await createTask(page, { title: "Anki" });
  const first = await addLocalSession(page, ZONE, task.id, { start: "08:00", end: "09:00" });
  const second = await addLocalSession(page, ZONE, task.id, { start: "10:00", end: "11:00" });
  await page.goto("/");
  await expect(sessionBlock(page, task.title, "08:00–09:00")).toBeVisible();
  await expect(sessionBlock(page, task.title, "10:00–11:00")).toBeVisible();
  await context.setOffline(true);
  for (const [range, label, value] of [
    ["08:00–09:00", "Заметка", "План"],
    ["10:00–11:00", "Начало", localInput(ZONE, "10:30")],
    ["08:00–09:00", "Конец", localInput(ZONE, "09:59")],
  ] as const) {
    await sessionBlock(page, task.title, range).click();
    const form = dialog(page, "Сессия");
    await field(form, label).fill(value);
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();
  }
  await expectQueueBanner(page, STATUS_OFFLINE_SAVED);
  await context.setOffline(false);
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
    { id: second.id, durationSec: 1800 },
    { id: first.id, note: "План", durationSec: 7140 },
  ]);
});

test("4. продление новой офлайн-сессии после сдвига соседней сохраняет обе сессии и 149 минут", async ({
  page,
  context,
}) => {
  const task = await createTask(page, { title: "Anki" });
  const second = await addLocalSession(page, ZONE, task.id, { start: "10:00", end: "11:00" });
  await page.goto("/");
  await expect(sessionBlock(page, task.title, "10:00–11:00")).toBeVisible();
  await context.setOffline(true);

  await addManualSessionOnHome(page, ZONE, {
    taskTitle: task.title,
    start: "08:00",
    end: "09:00",
  });
  await expect(sessionBlock(page, task.title, "08:00–09:00")).toBeVisible();

  await sessionBlock(page, task.title, "10:00–11:00").click();
  const secondForm = dialog(page, "Сессия");
  await field(secondForm, "Начало").fill(localInput(ZONE, "10:30"));
  await button(secondForm, "Сохранить").click();
  await expect(secondForm).toBeHidden();

  await sessionBlock(page, task.title, "08:00–09:00").click();
  const firstForm = dialog(page, "Сессия");
  await field(firstForm, "Конец").fill(localInput(ZONE, "09:59"));
  await button(firstForm, "Сохранить").click();
  await expect(firstForm).toBeHidden();

  await expectQueueBanner(page, STATUS_OFFLINE_SAVED);
  await context.setOffline(false);
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
    { id: second.id, durationSec: 1800 },
    { durationSec: 7140 },
  ]);
});

test("5. редактор таймера открывает заметку из диалога сессии до отправки", async ({
  page,
  context,
}) => {
  const task = await createTask(page, { title: "Anki" });
  await startTimer(page, task.id);
  await page.goto("/");
  const edit = page.getByRole("button", { name: /^Изменить сессию Anki, / });
  const opener = button(runningNow(page), "Написать заметку: Anki");
  await expect(edit).toBeVisible();
  await expect(opener).toBeVisible();
  await context.setOffline(true);
  await edit.click();
  const form = dialog(page, "Сессия");
  await field(form, "Заметка").fill("Из диалога");
  await button(form, "Сохранить").click();
  await expect(opener).toHaveText("Из диалога");
  await opener.click();
  await expect(runningNow(page).getByLabel("Заметка: Anki")).toHaveValue("Из диалога");
});

for (const action of ["запуск", "остановка"] as const) {
  test(`21. ${action} на странице задачи виден на главной без сети`, async ({ page, context }) => {
    const task = await createTask(page, { title: "Anki" });
    const start = action === "запуск";
    if (!start) await startTimer(page, task.id);
    await page.goto("/");
    if (start) {
      await expectPickerTasksLoaded(page, task.title);
      await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    } else {
      await expect(stopTimerButton(runningNow(page), task.title)).toBeVisible();
      await expect(page.getByRole("button", { name: /^Изменить сессию Anki, / })).toBeVisible();
    }
    await openTaskPage(page, task);
    await (start ? startTimerButton : stopTimerButton)(page, task.title).click();
    await expect((start ? stopTimerButton : startTimerButton)(page, task.title)).toBeVisible();
    await context.setOffline(true);
    await page.getByRole("link", { name: "Трекер", exact: true }).click();
    await expect(island(page, "Сводка за сегодня")).toBeVisible();
    await expect(stopTimerButton(runningNow(page), task.title)).toHaveCount(start ? 1 : 0);
    await expect(
      page.getByRole("button", {
        name: start ? /^Изменить сессию Anki, .*–идёт$/ : /^Изменить сессию Anki, .*–\d\d:\d\d$/,
      }),
    ).toBeVisible();
  });
}

test("21. запуск на главной виден на ранее открытой странице задачи без сети", async ({
  page,
  context,
}) => {
  const task = await createTask(page, { title: "Anki" });
  await openTaskPage(page, task);
  await expect(startTimerButton(page, task.title)).toBeVisible();

  await page.getByRole("link", { name: "Трекер", exact: true }).click();
  await expectPickerTasksLoaded(page, task.title);
  await startFromPicker(page, task.title);
  await expect(stopTimerButton(runningNow(page), task.title)).toBeVisible();

  await context.setOffline(true);
  await runningNow(page).getByRole("link", { name: task.title, exact: true }).click();
  await expect(stopTimerButton(page, task.title)).toBeVisible();
});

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

test("22. новая запись другой задачи уходит сразу после прохода с Retry-After", async ({
  page,
  context,
}) => {
  const first = await createTask(page, { title: "Anki" });
  const second = await createTask(page, { title: "Бег" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, first.title, second.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
  await context.setOffline(true);
  await startFromPicker(page, first.title);
  await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

  // Hold the first sync after its last read, before the store schedules the retry.
  const release = deferred();
  let finishing = false;
  await page.exposeFunction("holdSyncResult", async () => {
    finishing = true;
    await release.promise;
  });
  await page.evaluate(() => {
    const locks = navigator.locks;
    const request = locks.request;
    locks.request = new Proxy(request, {
      async apply(target, receiver, args) {
        const result = await Reflect.apply(target, receiver, args);
        locks.request = request;
        await (
          window as Window & typeof globalThis & { holdSyncResult: () => Promise<void> }
        ).holdSyncResult();
        return result;
      },
    });
  });
  const retry = await failFirst(context, [`/api/tasks/${first.id}/start`], "POST", 429, 30);
  try {
    await context.setOffline(false);
    await expect.poll(() => finishing).toBe(true);
    await context.setOffline(true);
    await startFromPicker(page, second.title);
    await expect(stopTimerButton(region(page, "Сейчас идут · 2"), second.title)).toBeVisible();
    await context.setOffline(false);
    await expectQueueBanner(page, STATUS_SENDING);
  } finally {
    release.resolve();
  }
  await expect
    .poll(() => activeTimers(page), { timeout: SYNC_TIMEOUT_MS })
    .toMatchObject([{ taskId: second.id }]);
  expect(Date.now()).toBeLessThan(retry.deadline());
  await expectQueueBanner(page, STATUS_RETRY);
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

test.describe("Повторная отправка и сверка офлайн-данных", () => {
  test("новый запуск дожидается повтора остановки после 503", async ({ page, context }) => {
    const task = await createTask(page, { title: "Anki" });
    const first = await startTimer(page, task.id);
    await openTaskPage(page, task);
    const retry = await failFirst(context, [`/api/sessions/${first.id}/stop`], "POST", 503, 4);
    const starts: number[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/api/tasks/${task.id}/start`)
        starts.push(Date.now());
    });

    await stopTimerButton(page, task.title).click();
    await expectQueueBanner(page, STATUS_RETRY);
    await startTimerButton(page, task.title).click();
    expect(Date.now()).toBeLessThan(retry.deadline());
    await expect(stopTimerButton(page, task.title)).toBeVisible();
    await expectNoQueueBanner(page);
    await retry.expectOneRetry();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toBeGreaterThanOrEqual(retry.deadline());
    const sessions = await getTaskSessionsWithDuration(page, task.id);
    expect(sessions).toMatchObject([{ id: first.id, endedAt: null, runId: expect.any(String) }]);
    expect(sessions[0]).not.toMatchObject({ runId: first.id });
  });

  test("уже открытая вкладка повторяет остановку после 429 и закрытия первой", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Чтение" });
    const first = await startTimer(page, task.id);
    const other = await context.newPage();
    await page.goto("/");
    await other.goto("/");
    const stop = stopTimerButton(runningNow(other), task.title);
    await expect(stop).toBeVisible();
    const retry = await failFirst(context, [`/api/sessions/${first.id}/stop`], "POST", 429, 4);

    await stopTimerButton(runningNow(page), task.title).click();
    await expectQueueBanner(page, STATUS_RETRY);
    await expect(stop).toBeHidden();
    await page.close();
    expect(Date.now()).toBeLessThan(retry.deadline());
    await retry.expectOneRetry();
    await expectNoQueueBanner(other);
    expect(await activeTimers(other)).toEqual([]);
    expect(await getTaskSessionsWithDuration(other, task.id)).toMatchObject([
      { id: first.id, endedAt: expect.any(String) },
    ]);
  });

  test("обрыв тела ответа 201 повторяет ручную сессию с тем же ключом без дубликата", async ({
    page,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, task.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    const path = `/api/tasks/${task.id}/sessions`;
    const keys: (string | undefined)[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === path)
        keys.push(request.headers()["idempotency-key"]);
    });
    await page.evaluate((path) => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (response.status !== 201 || new URL(response.url).pathname !== path) return response;
        window.fetch = original;
        const interrupted = new ReadableStream({
          start(controller) {
            controller.error(new TypeError("Connection closed"));
          },
        });
        return new Response(interrupted, response);
      };
    }, path);

    await addManualSessionOnHome(page, ZONE, {
      taskTitle: task.title,
      start: "09:00",
      end: "09:30",
      note: "План",
    });
    await expect.poll(() => keys.length, { timeout: SYNC_TIMEOUT_MS }).toBe(2);
    await expectNoQueueBanner(page);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
      { durationSec: 1_800, note: "План" },
    ]);
  });

  test("отложенная остановка не скрывает новый запуск с прежним ID сессии", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    const first = await startTimer(page, task.id);
    await page.goto("/");
    const stop = stopTimerButton(runningNow(page), task.title);
    await expect(stop).toBeVisible();
    const release = deferred();
    let attempts = 0;
    await context.route(`**/api/sessions/${first.id}/stop`, async (route) => {
      if (++attempts === 1) return retryResponse(route, 503, 2);
      await release.promise;
      await route.continue();
    });
    await stop.click();
    try {
      await expectQueueBanner(page, STATUS_RETRY);
      await expect(stop).toBeHidden();
      await stopTaskTimer(page, task.id);
      const resumed = await startTimer(page, task.id);
      expect(resumed.id).toBe(first.id);
      expect(resumed).not.toMatchObject({ runId: first.id });

      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const range = `${localTime(ZONE, resumed.startedAt)}–идёт`;
      await expect(stop).toBeVisible();
      await expect(sessionBlock(page, task.title, range)).toBeVisible();
      const details = await context.newPage();
      await openTaskPage(details, task);
      await expect(stopTimerButton(details, task.title)).toBeVisible();
      const date = localDateRu(ZONE, resumed.startedAt);
      await expect(button(details, `Изменить сессию ${date} ${range}`)).toBeVisible();
    } finally {
      release.resolve();
    }
    await expectNoQueueBanner(page);
    expect(attempts).toBe(2);
    expect(await activeTimers(page)).toMatchObject([{ id: first.id, endedAt: null }]);
  });

  test("вне показанной недели главная отклоняет пересечение с локальной записью", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Чтение" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, task.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    await context.setOffline(true);
    const form = dialog(page, "Новая сессия");
    const date = localIso(ZONE, "09:00", 14).slice(0, 10);
    async function add(start: string, end: string) {
      await button(page, "Добавить вручную").click();
      await selectTaskInSessionDialog(form, task.title);
      await field(form, "Начало").fill(`${date}T${start}`);
      await field(form, "Конец").fill(`${date}T${end}`);
      await button(form, "Сохранить").click();
    }

    await add("09:00", "09:30");
    await expect(form).toBeHidden();
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);
    await add("09:15", "09:45");
    await expect(textOf(form, "Пересекается с другой сессией этой задачи")).toBeVisible();
    await button(form, "Закрыть").click();
    await context.setOffline(false);
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
      { startedAt: new Date(localIso(ZONE, "09:00", 14)).toISOString(), durationSec: 1_800 },
    ]);
  });

  test("ручная сессия и правка соседней сессии дожидаются повтора остановки таймера через поле «Конец» после 429", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    const earlier = await addLocalSession(page, ZONE, task.id, { start: "08:00", end: "08:30" });
    const running = await startTimer(page, task.id);
    await editSessionById(page, running.id, {
      startedAt: new Date(localIso(ZONE, "09:00")).toISOString(),
    });
    await page.goto("/");
    await expect(stopTimerButton(runningNow(page), task.title)).toBeVisible();
    await expect(sessionBlock(page, task.title, "08:00–08:30")).toBeVisible();

    const retry = await failFirst(context, [`/api/sessions/${running.id}`], "PATCH", 429, 4);
    const createdAt: number[] = [];
    const editedAt: number[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === `/api/tasks/${task.id}/sessions`) {
        createdAt.push(Date.now());
      }
      if (request.method() === "PATCH" && path === `/api/sessions/${earlier.id}`) {
        editedAt.push(Date.now());
      }
    });

    await sessionBlock(page, task.title, "09:00–идёт").click();
    const stopForm = dialog(page, "Сессия");
    await field(stopForm, "Конец").fill(localInput(ZONE, "09:20"));
    await button(stopForm, "Сохранить").click();
    await expect(stopForm).toBeHidden();
    await expectQueueBanner(page, STATUS_RETRY);
    await expect(runningNow(page)).toHaveCount(0);

    await addManualSessionOnHome(page, ZONE, {
      taskTitle: task.title,
      start: "09:30",
      end: "09:45",
      note: "После остановки",
    });

    await sessionBlock(page, task.title, "08:00–08:30").click();
    const editForm = dialog(page, "Сессия");
    await field(editForm, "Начало").fill(localInput(ZONE, "09:50"));
    await field(editForm, "Конец").fill(localInput(ZONE, "10:05"));
    await button(editForm, "Сохранить").click();
    await expect(editForm).toBeHidden();

    expect(Date.now()).toBeLessThan(retry.deadline());
    expect(createdAt).toEqual([]);
    expect(editedAt).toEqual([]);

    await expectNoQueueBanner(page);
    await retry.expectOneRetry();
    expect(createdAt).toHaveLength(1);
    expect(createdAt[0]).toBeGreaterThanOrEqual(retry.deadline());
    expect(editedAt).toHaveLength(1);
    expect(editedAt[0]).toBeGreaterThanOrEqual(retry.deadline());

    const sessions = await getTaskSessionsWithDuration(page, task.id);
    expect(sessions).toHaveLength(3);
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: running.id, durationSec: 1_200 }),
        expect.objectContaining({ note: "После остановки", durationSec: 900 }),
        expect.objectContaining({ id: earlier.id, durationSec: 900 }),
      ]),
    );
  });

  test("ручная сессия дожидается повтора остановки кнопкой «Стоп» после 429", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    const running = await startTimer(page, task.id);
    await page.goto("/");
    const stop = stopTimerButton(runningNow(page), task.title);
    await expect(stop).toBeVisible();

    const retry = await failFirst(context, [`/api/sessions/${running.id}/stop`], "POST", 429, 4);
    const createdAt: number[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === `/api/tasks/${task.id}/sessions`) {
        createdAt.push(Date.now());
      }
    });

    await stop.click();
    await expectQueueBanner(page, STATUS_RETRY);
    await expect(stop).toBeHidden();

    await addManualSessionOnHome(page, ZONE, {
      taskTitle: task.title,
      start: "09:30",
      end: "09:45",
      note: "После стопа",
    });

    expect(Date.now()).toBeLessThan(retry.deadline());
    expect(createdAt).toEqual([]);

    await expectNoQueueBanner(page);
    await retry.expectOneRetry();
    expect(createdAt).toHaveLength(1);
    expect(createdAt[0]).toBeGreaterThanOrEqual(retry.deadline());
    expect(await getTaskSessionsWithDuration(page, task.id)).toHaveLength(2);
  });

  test("ручная сессия и правка соседней сессии дожидаются повтора правки времени завершённой сессии после 429", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    const first = await addLocalSession(page, ZONE, task.id, { start: "09:00", end: "09:30" });
    const second = await addLocalSession(page, ZONE, task.id, { start: "09:40", end: "10:00" });
    await page.goto("/");
    await expect(sessionBlock(page, task.title, "09:00–09:30")).toBeVisible();
    await expect(sessionBlock(page, task.title, "09:40–10:00")).toBeVisible();

    const retry = await failFirst(context, [`/api/sessions/${first.id}`], "PATCH", 429, 5);
    const createdAt: number[] = [];
    const editedAt: number[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === `/api/tasks/${task.id}/sessions`) {
        createdAt.push(Date.now());
      }
      if (request.method() === "PATCH" && path === `/api/sessions/${second.id}`) {
        editedAt.push(Date.now());
      }
    });

    await sessionBlock(page, task.title, "09:00–09:30").click();
    const firstForm = dialog(page, "Сессия");
    await field(firstForm, "Конец").fill(localInput(ZONE, "09:15"));
    await button(firstForm, "Сохранить").click();
    await expect(firstForm).toBeHidden();
    await expectQueueBanner(page, STATUS_RETRY);
    await expect(sessionBlock(page, task.title, "09:00–09:15")).toBeVisible();

    await addManualSessionOnHome(page, ZONE, {
      taskTitle: task.title,
      start: "09:18",
      end: "09:25",
      note: "В окне после правки",
    });

    await sessionBlock(page, task.title, "09:40–10:00").click();
    const secondForm = dialog(page, "Сессия");
    await field(secondForm, "Начало").fill(localInput(ZONE, "09:27"));
    await button(secondForm, "Сохранить").click();
    await expect(secondForm).toBeHidden();

    expect(Date.now()).toBeLessThan(retry.deadline());
    expect(createdAt).toEqual([]);
    expect(editedAt).toEqual([]);

    await expectNoQueueBanner(page);
    await retry.expectOneRetry();
    expect(createdAt).toHaveLength(1);
    expect(createdAt[0]).toBeGreaterThanOrEqual(retry.deadline());
    expect(editedAt).toHaveLength(1);
    expect(editedAt[0]).toBeGreaterThanOrEqual(retry.deadline());

    const sessions = await getTaskSessionsWithDuration(page, task.id);
    expect(sessions).toHaveLength(3);
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, durationSec: 900 }),
        expect.objectContaining({ note: "В окне после правки", durationSec: 420 }),
        expect.objectContaining({ id: second.id, durationSec: 1_980 }),
      ]),
    );
  });

  test("18. «Остановить все» с сетью при одном локальном таймере останавливает серверный таймер прямым запросом без тела", async ({
    page,
    context,
  }) => {
    const serverTask = await createTask(page, { title: "Серверный" });
    const localTask = await createTask(page, { title: "Локальный" });
    const serverRunning = await startTimer(page, serverTask.id);
    await page.goto("/");
    await expect(stopTimerButton(runningNow(page), serverTask.title)).toBeVisible();
    await expectPickerTasksLoaded(page, localTask.title);

    const localRequests: string[] = [];
    const startPath = `/api/tasks/${localTask.id}/start`;
    const createPath = `/api/tasks/${localTask.id}/sessions`;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && [startPath, createPath].includes(path))
        localRequests.push(path);
    });
    const retry = await failFirst(context, [startPath, createPath], "POST", 429, 4);
    await startFromPicker(page, localTask.title);
    await expectQueueBanner(page, STATUS_RETRY);
    const timers = region(page, "Сейчас идут · 2");
    await expect(stopTimerButton(timers, localTask.title)).toBeVisible();

    const serverStops: { body: string | null; runId: string | undefined }[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === `/api/sessions/${serverRunning.id}/stop`
      ) {
        serverStops.push({
          body: request.postData(),
          runId: request.headers()["x-stt-run-id"],
        });
      }
    });

    await button(timers, "Остановить все").click();
    await expect(runningNow(page)).toHaveCount(0);
    await expect.poll(() => activeTimers(page), { timeout: SYNC_TIMEOUT_MS }).toHaveLength(0);
    expect(serverStops).toHaveLength(1);
    expect(serverStops[0]?.body ?? "").toBe("");
    expect(serverStops[0]?.runId).toBe(serverRunning.id);

    await expectNoQueueBanner(page);
    await retry.expectOneRetry();
    expect(localRequests).toEqual([startPath, createPath]);
    expect(await activeTimers(page)).toHaveLength(0);
    expect(await getTaskSessionsWithDuration(page, localTask.id)).toMatchObject([
      { endedAt: expect.any(String) },
    ]);
  });

  test("19. остановка локального таймера после 503 на старте отправляет завершённый интервал без повторного /start", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, task.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    const startPath = `/api/tasks/${task.id}/start`;
    const createPath = `/api/tasks/${task.id}/sessions`;
    const requests: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && [startPath, createPath].includes(path)) {
        requests.push(path);
      }
    });
    const retry = await failFirst(context, [startPath, createPath], "POST", 503, 4);

    await startFromPicker(page, task.title);
    await expectQueueBanner(page, STATUS_RETRY);
    const stop = stopTimerButton(runningNow(page), task.title);
    await expect(stop).toBeVisible();

    await stop.click();
    await expect(runningNow(page)).toHaveCount(0);
    await expectNoQueueBanner(page);
    await retry.expectOneRetry();

    expect(requests).toEqual([startPath, createPath]);
    expect(await activeTimers(page)).toEqual([]);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([
      { endedAt: expect.any(String) },
    ]);
  });

  test("13. главная отклоняет пересечение с загруженной на странице задачи сессией старше недели", async ({
    page,
    context,
  }) => {
    const task = await createTask(page, { title: "Чтение" });
    const oldStart = localIso(ZONE, "09:00", 14);
    const oldEnd = localIso(ZONE, "10:00", 14);
    const existing = await addSession(page, task.id, {
      startedAt: new Date(oldStart).toISOString(),
      endedAt: new Date(oldEnd).toISOString(),
    });

    await openTaskPage(page, task);
    const oldDate = localDateRu(ZONE, oldStart);
    await expect(button(page, `Изменить сессию ${oldDate} 09:00–10:00`)).toBeVisible();

    await page.getByRole("link", { name: "Трекер", exact: true }).click();
    await expectPickerTasksLoaded(page, task.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await button(page, "Добавить вручную").click();
    const form = dialog(page, "Новая сессия");
    await selectTaskInSessionDialog(form, task.title);
    const date = oldStart.slice(0, 10);
    await field(form, "Начало").fill(`${date}T09:15`);
    await field(form, "Конец").fill(`${date}T09:45`);
    await button(form, "Сохранить").click();

    await expect(textOf(form, "Пересекается с другой сессией этой задачи")).toBeVisible();
    await button(form, "Закрыть").click();
    await context.setOffline(false);
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, task.id)).toMatchObject([{ id: existing.id }]);
  });
});
