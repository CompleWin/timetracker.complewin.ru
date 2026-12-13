import { expect, test as base, type Page } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localInput,
  localIso,
  loginInZone,
  weekdayDateRu,
} from "./helpers/afternoon.ts";
import { openAccountMenu } from "./helpers/account-menu.ts";
import { activeTimers, createTask, listTasks, setTimeZone, startTimer } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { clockIn, expectClockTicks, readClockSec } from "./helpers/clock.ts";
import {
  addManualSessionOnHome,
  deferred,
  editSessionById,
  expectNoQueueBanner,
  expectPickerTasksLoaded,
  expectQueueBanner,
  getTaskSessionsWithDuration,
  getTaskWithTotal,
  STATUS_OFFLINE_SAVED,
  STATUS_RETRY,
  STATUS_SENDING,
  stopTaskTimer,
  SYNC_TIMEOUT_MS,
  waitRealMs,
} from "./helpers/offline-queue.ts";
import {
  openPicker,
  projectTree,
  startFromPicker,
  startTimerButton,
  stopTimerButton,
} from "./helpers/picker.ts";
import {
  isControlledByServiceWorker,
  reloadOnceServiceWorkerIsActive,
  SERVICE_WORKER_TEST_TIMEOUT_MS,
} from "./helpers/service-worker.ts";
import { returnToTab, sessionBlock, timeline } from "./helpers/timeline.ts";
import {
  button,
  dialog,
  field,
  heading,
  island,
  region,
  runningNow,
  textOf,
} from "./helpers/ui.ts";
import { urlMatching } from "./helpers/url.ts";

const ZONE = afternoonZone();
const MUTATION_METHODS = new Set(["POST", "PATCH", "PUT"]);

const test = base.extend<{ secondDevice: Page }>({
  secondDevice: async ({ browser }, use) => {
    const context = await browser.newContext({ timezoneId: ZONE.timezoneId });
    await use(await context.newPage());
    await context.close();
  },
});

test.use({ timezoneId: ZONE.timezoneId });

function utcIso(time: string): string {
  return new Date(localIso(ZONE, time)).toISOString();
}

async function loginBothDevices(page: Page, secondDevice: Page): Promise<void> {
  const user = await loginAs(page);
  await setTimeZone(page, ZONE.timezoneId);
  await loginAs(secondDevice, user);
}

test.describe("Разрешение конфликтов с двух устройств", () => {
  test("6. остановка без сети раньше, чем на втором устройстве: после подключения остаётся более ранний конец", async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const anki = await createTask(page, { title: "Anki" });
    await startTimer(page, anki.id);
    await page.goto("/");
    await expect(stopTimerButton(runningNow(page), anki.title)).toBeVisible();
    await secondDevice.goto("/");
    await expect(textOf(runningNow(secondDevice), anki.title)).toBeVisible();

    await context.setOffline(true);
    await expect.poll(() => readClockSec(clockIn(runningNow(page)))).toBeGreaterThanOrEqual(1);
    await stopTimerButton(runningNow(page), anki.title).click();
    await expect(runningNow(page)).toHaveCount(0);

    const secondClock = clockIn(runningNow(secondDevice));
    const afterOfflineStopSec = await readClockSec(secondClock);
    await expect
      .poll(() => readClockSec(secondClock))
      .toBeGreaterThanOrEqual(afterOfflineStopSec + 2);
    const stoppedLater = await stopTaskTimer(secondDevice, anki.id);

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    const sessions = await getTaskSessionsWithDuration(page, anki.id);
    expect(sessions).toHaveLength(1);
    const [saved] = sessions;
    expect(saved?.endedAt).not.toBeNull();
    expect(Date.parse(saved?.endedAt ?? "")).toBeLessThan(Date.parse(stoppedLater.endedAt ?? ""));
  });

  test("6. остановка на втором устройстве раньше, чем без сети: после подключения остаётся более ранний конец", async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const anki = await createTask(page, { title: "Anki" });
    await startTimer(page, anki.id);
    await page.goto("/");
    await expect(stopTimerButton(runningNow(page), anki.title)).toBeVisible();

    await context.setOffline(true);
    const stoppedEarly = await stopTaskTimer(secondDevice, anki.id);
    await waitRealMs(2_000);

    await stopTimerButton(runningNow(page), anki.title).click();
    await expect(runningNow(page)).toHaveCount(0);

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      { id: stoppedEarly.id, endedAt: stoppedEarly.endedAt },
    ]);
  });

  test("7. после остановки и повторного запуска на втором устройстве запоздалая офлайн-остановка первого запуска не завершает второй", async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const anki = await createTask(page, { title: "Anki" });
    await startTimer(page, anki.id);
    await page.goto("/");
    await expect(stopTimerButton(runningNow(page), anki.title)).toBeVisible();

    await context.setOffline(true);
    await stopTaskTimer(secondDevice, anki.id);
    await waitRealMs(1_000);
    await startTimer(secondDevice, anki.id);

    await stopTimerButton(runningNow(page), anki.title).click();
    await expect(runningNow(page)).toHaveCount(0);

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    await expect.poll(() => activeTimers(page)).toMatchObject([{ taskId: anki.id, endedAt: null }]);
    await returnToTab(page);
    await expect(textOf(runningNow(page), anki.title)).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  });

  test("8. офлайн-правка начала и заметки раньше онлайн-правки заметки: сохраняются новое начало и более поздняя заметка", async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const anki = await createTask(page, { title: "Anki" });
    const created = await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:20" });
    await page.goto("/");
    const savedBlock = sessionBlock(page, anki.title, "10:00–10:20");
    await expect(savedBlock).toBeVisible();
    await expect(textOf(island(page, "Сводка за сегодня"), "1 сессия")).toBeVisible();

    await context.setOffline(true);
    await savedBlock.click();
    const form = dialog(page, "Сессия");
    await field(form, "Начало").fill(localInput(ZONE, "09:55"));
    await field(form, "Заметка").fill("План");
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();

    await waitRealMs(1_500);
    await editSessionById(secondDevice, created.id, { note: "Итог" });

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      {
        id: created.id,
        startedAt: utcIso("09:55"),
        endedAt: utcIso("10:20"),
        note: "Итог",
      },
    ]);
  });

  test("8. офлайн-правка начала и заметки позже онлайн-правки заметки: сохраняются новое начало и офлайн-заметка", async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const anki = await createTask(page, { title: "Anki" });
    const created = await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:20" });
    await page.goto("/");
    const savedBlock = sessionBlock(page, anki.title, "10:00–10:20");
    await expect(savedBlock).toBeVisible();
    await expect(textOf(island(page, "Сводка за сегодня"), "1 сессия")).toBeVisible();

    await context.setOffline(true);
    await editSessionById(secondDevice, created.id, { note: "Итог" });
    await waitRealMs(1_500);

    await savedBlock.click();
    const form = dialog(page, "Сессия");
    await field(form, "Начало").fill(localInput(ZONE, "09:55"));
    await field(form, "Заметка").fill("План");
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      {
        id: created.id,
        startedAt: utcIso("09:55"),
        endedAt: utcIso("10:20"),
        note: "План",
      },
    ]);
  });

  test("9. ручное исправление конца сохраняется поверх более ранней офлайн-остановки, а последующая ручная правка заменяет его", async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const anki = await createTask(page, { title: "Anki" });
    const running = await startTimer(page, anki.id);
    await editSessionById(page, running.id, { startedAt: localIso(ZONE, "10:00") });
    await page.goto("/");
    await expect(stopTimerButton(runningNow(page), anki.title)).toBeVisible();
    await expect(sessionBlock(page, anki.title, "10:00–идёт")).toBeVisible();

    await context.setOffline(true);
    await stopTimerButton(runningNow(page), anki.title).click();
    await expect(runningNow(page)).toHaveCount(0);

    await waitRealMs(2_000);
    const stoppedLater = await stopTaskTimer(secondDevice, anki.id);
    const manualEnd = new Date(Date.parse(stoppedLater.endedAt ?? "") - 100).toISOString();
    await editSessionById(secondDevice, running.id, { endedAt: manualEnd });

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      { id: running.id, endedAt: manualEnd },
    ]);

    await page.reload();
    await page.getByRole("button", { name: /^Изменить сессию Anki, 10:00–/ }).click();
    const form = dialog(page, "Сессия");
    await field(form, "Конец").fill(localInput(ZONE, "10:18"));
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      { id: running.id, endedAt: utcIso("10:18") },
    ]);
  });
});

test.describe("Повторное открытие под service worker", () => {
  test.describe.configure({ timeout: SERVICE_WORKER_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await loginInZone(page, ZONE);
  });

  test("10. закрытие и открытие / без сети восстанавливает день, задачи, идущий таймер и ручную сессию; после подключения в открытой вкладке всё отправляется", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const run = await createTask(page, { title: "Бег" });
    await page.goto("/");
    await reloadOnceServiceWorkerIsActive(page);
    expect(await isControlledByServiceWorker(page)).toBe(true);

    await context.setOffline(true);
    await startFromPicker(page, anki.title);
    await addManualSessionOnHome(page, ZONE, {
      taskTitle: run.title,
      start: "09:00",
      end: "09:30",
      note: "До закрытия",
    });
    const clockBeforeClose = clockIn(runningNow(page));
    await expect.poll(() => readClockSec(clockBeforeClose)).toBeGreaterThanOrEqual(2);
    const elapsedBeforeClose = await readClockSec(clockBeforeClose);

    await page.close();
    await waitRealMs(1_500);

    const reopened = await context.newPage();
    await reopened.goto("/");

    await expect(textOf(timeline(reopened), weekdayDateRu(ZONE))).toBeVisible();
    await expect(sessionBlock(reopened, run.title, "09:00–09:30")).toBeVisible();
    const running = runningNow(reopened);
    await expect(textOf(running, anki.title)).toBeVisible();
    await expectClockTicks(clockIn(running));
    expect(await readClockSec(clockIn(running))).toBeGreaterThanOrEqual(elapsedBeforeClose + 1);
    await expectQueueBanner(reopened, STATUS_OFFLINE_SAVED);

    await openPicker(reopened);
    await button(projectTree(reopened), "Без проекта").click();
    await expect(startTimerButton(reopened, run.title)).toBeVisible();
    await reopened.keyboard.press("Escape");

    await stopTimerButton(running, anki.title).click();
    await expect(running).toHaveCount(0);

    await sessionBlock(reopened, run.title, "09:00–09:30").click();
    const form = dialog(reopened, "Сессия");
    await field(form, "Заметка").fill("После перезапуска");
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();

    await context.setOffline(false);
    await expectNoQueueBanner(reopened);

    expect(await activeTimers(reopened)).toEqual([]);
    const ankiSessions = await getTaskSessionsWithDuration(reopened, anki.id);
    expect(ankiSessions).toHaveLength(1);
    expect(ankiSessions[0]?.endedAt).not.toBeNull();
    expect(await getTaskSessionsWithDuration(reopened, run.id)).toMatchObject([
      { startedAt: utcIso("09:00"), endedAt: utcIso("09:30"), note: "После перезапуска" },
    ]);
  });

  test("10. изменения, сделанные без сети перед закрытием вкладки, отправляются при следующем запуске с сетью без действий пользователя", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await reloadOnceServiceWorkerIsActive(page);
    expect(await isControlledByServiceWorker(page)).toBe(true);

    await context.setOffline(true);
    await addManualSessionOnHome(page, ZONE, {
      taskTitle: anki.title,
      start: "09:00",
      end: "09:30",
      note: "На следующем запуске",
    });
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);
    await page.close();

    await context.setOffline(false);
    const nextLaunch = await context.newPage();
    await nextLaunch.goto("/");
    await expectNoQueueBanner(nextLaunch);

    await expect
      .poll(() => getTaskSessionsWithDuration(nextLaunch, anki.id), { timeout: SYNC_TIMEOUT_MS })
      .toMatchObject([
        { startedAt: utcIso("09:00"), endedAt: utcIso("09:30"), note: "На следующем запуске" },
      ]);
  });
});

test.describe("Повторы, потеря ответа и изоляция аккаунтов", () => {
  test.use({ serviceWorkers: "block" });

  test.afterEach(async ({ context }) => {
    await context.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("11. потеря ответа после создания сессии и повторная отправка из двух вкладок создают одну сессию с однократным учётом времени", async ({
    page,
    context,
  }) => {
    await loginInZone(page, ZONE);
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, anki.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    await expect(button(page, "Добавить вручную")).toBeVisible();
    const secondTab = await context.newPage();
    await secondTab.goto("/");
    await expectPickerTasksLoaded(secondTab, anki.title);
    await expect(textOf(island(secondTab, "Сводка за сегодня"), "0 сессий")).toBeVisible();
    await expect(button(secondTab, "Добавить вручную")).toBeVisible();

    await context.setOffline(true);
    await addManualSessionOnHome(page, ZONE, {
      taskTitle: anki.title,
      start: "09:00",
      end: "09:30",
      note: "Потерянный ответ",
    });

    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    const attempts: { key: string | undefined; status: number }[] = [];
    const firstResponseLost = deferred();
    let dropResponse = true;
    await context.route(urlMatching(`/api/tasks/${anki.id}/sessions`), async (route) => {
      const request = route.request();
      if (request.method() !== "POST") {
        await route.continue();
        return;
      }
      const loseResponse = dropResponse;
      dropResponse = false;
      if (!loseResponse) await firstResponseLost.promise;
      try {
        const response = await route.fetch();
        attempts.push({ key: request.headers()["idempotency-key"], status: response.status() });
        if (loseResponse) await route.abort("failed");
        else await route.fulfill({ response });
      } finally {
        if (loseResponse) firstResponseLost.resolve();
      }
    });

    await context.setOffline(false);
    await returnToTab(page);
    await returnToTab(secondTab);

    await expect
      .poll(() => attempts.length, { timeout: SYNC_TIMEOUT_MS })
      .toBeGreaterThanOrEqual(2);
    const first = attempts[0];
    expect(first?.key).toBeTruthy();
    expect(first?.status).toBe(201);
    for (const attempt of attempts.slice(1)) expect(attempt).toEqual(first);
    await expectNoQueueBanner(page);
    await expectNoQueueBanner(secondTab);

    const sessions = await getTaskSessionsWithDuration(page, anki.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      startedAt: utcIso("09:00"),
      endedAt: utcIso("09:30"),
      durationSec: 1_800,
      note: "Потерянный ответ",
    });
    expect(await getTaskWithTotal(page, anki.id)).toMatchObject({ totalSec: 1_800 });
  });

  test("11. при 503 видны «Отправляем изменения» и «Не удалось отправить…», запись переживает перезагрузку и исчезает после успешного повтора", async ({
    page,
    context,
  }) => {
    await loginInZone(page, ZONE);
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, anki.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await addManualSessionOnHome(page, ZONE, {
      taskTitle: anki.title,
      start: "09:00",
      end: "09:30",
      note: "После 503",
    });

    let failWith503 = true;
    let firstAttempt = true;
    const releaseFirstAttempt = deferred();
    await context.route(urlMatching(`/api/tasks/${anki.id}/sessions`), async (route) => {
      if (failWith503 && route.request().method() === "POST") {
        if (firstAttempt) {
          firstAttempt = false;
          await releaseFirstAttempt.promise;
        }
        await route.fulfill({
          status: 503,
          headers: {
            "x-server-now": new Date().toISOString(),
            "retry-after": "1",
          },
          json: { error: { code: "internal_error", message: "Service unavailable" } },
        });
        return;
      }
      await route.continue();
    });

    try {
      await context.setOffline(false);
      await expectQueueBanner(page, STATUS_SENDING);
    } finally {
      releaseFirstAttempt.resolve();
    }

    await expectQueueBanner(page, STATUS_RETRY);

    await page.reload();
    await expect(sessionBlock(page, anki.title, "09:00–09:30")).toBeVisible();
    expect(await getTaskSessionsWithDuration(page, anki.id)).toEqual([]);

    failWith503 = false;
    await expect
      .poll(() => getTaskSessionsWithDuration(page, anki.id), { timeout: SYNC_TIMEOUT_MS })
      .toMatchObject([{ startedAt: utcIso("09:00"), endedAt: utcIso("09:30"), note: "После 503" }]);
    await expectNoQueueBanner(page);
  });

  test("11. запоздалое обновление страницы с сервера не затирает более свежую локальную заметку", async ({
    page,
    context,
  }) => {
    await loginInZone(page, ZONE);
    const anki = await createTask(page, { title: "Anki" });
    const running = await startTimer(page, anki.id);
    const run = await createTask(page, { title: "Бег" });
    await editSessionById(page, running.id, { note: "Прежняя заметка" });
    await page.goto("/");
    const activeRegion = page.getByRole("region", { name: /^Сейчас ид(?:ёт|ут · 2)$/ });
    const noteButton = button(activeRegion, "Написать заметку: Anki");
    const noteField = activeRegion.getByLabel("Заметка: Anki", { exact: true });
    const savedMark = textOf(activeRegion, "Сохранено");
    await expect(noteButton).toHaveText("Прежняя заметка");
    await expect(textOf(activeRegion, run.title)).toHaveCount(0);
    await startTimer(page, run.id);

    let staleGetCaptured = false;
    const releaseStaleGet = deferred();
    const releaseNoteSave = deferred();

    await context.route(urlMatching("/api/timers/active"), async (route) => {
      const response = await route.fetch();
      staleGetCaptured = true;
      await releaseStaleGet.promise;
      await route.fulfill({ response });
    });
    await context.route(urlMatching(`/api/sessions/${running.id}`), async (route) => {
      if (route.request().method() === "PATCH") await releaseNoteSave.promise;
      await route.continue();
    });

    const newNote = "Свежая локальная заметка";
    try {
      await returnToTab(page);
      await expect.poll(() => staleGetCaptured, { timeout: SYNC_TIMEOUT_MS }).toBe(true);
      await noteButton.click();
      await noteField.fill(newNote);
      await expect(savedMark).toBeHidden();

      releaseStaleGet.resolve();
      const bothTimers = region(page, "Сейчас идут · 2");
      await expect(heading(bothTimers, "Сейчас идут · 2")).toBeVisible();
      await expect(textOf(bothTimers, run.title)).toBeVisible();
      await expect(noteField).toHaveValue(newNote);
      await expect(savedMark).toBeHidden();

      releaseNoteSave.resolve();
      await expect(savedMark).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
      await noteField.press("Enter");
      await expect(noteButton).toHaveText(newNote);
    } finally {
      releaseStaleGet.resolve();
      releaseNoteSave.resolve();
    }

    await expect
      .poll(() => getTaskSessionsWithDuration(page, anki.id), { timeout: SYNC_TIMEOUT_MS })
      .toMatchObject([{ id: running.id, note: newNote }]);
  });

  test("12. при 401 очередь сохраняется, другой пользователь не видит данные и не шлёт запросы первого, повторный вход владельца отправляет один раз", async ({
    page,
    context,
  }) => {
    const owner = await loginAs(page);
    await setTimeZone(page, ZONE.timezoneId);
    const secretTask = await createTask(page, { title: "Секретная задача" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, secretTask.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await startFromPicker(page, secretTask.title);
    const activeRegion = runningNow(page);
    await button(activeRegion, `Написать заметку: ${secretTask.title}`).click();
    await activeRegion
      .getByLabel(`Заметка: ${secretTask.title}`, { exact: true })
      .fill("Секретная заметка");
    await page.keyboard.press("Enter");
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    await context.clearCookies();
    const unauthorized = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.startsWith("/api/") && response.status() === 401,
    );
    await context.setOffline(false);
    await returnToTab(page);
    await unauthorized;

    const otherMutations: string[] = [];
    const onRequest = (request: { method(): string; url(): string }) => {
      const pathname = new URL(request.url()).pathname;
      if (
        pathname.startsWith("/api/") &&
        pathname !== "/api/me" &&
        MUTATION_METHODS.has(request.method())
      ) {
        otherMutations.push(`${request.method()} ${pathname}`);
      }
    };

    await loginInZone(page, ZONE);
    page.on("request", onRequest);
    await page.goto("/");
    await expect(textOf(page, secretTask.title)).toHaveCount(0);
    await expect(textOf(page, "Секретная заметка")).toHaveCount(0);
    await expect(runningNow(page)).toHaveCount(0);
    await expectNoQueueBanner(page);
    await waitRealMs(1_000);
    page.off("request", onRequest);

    expect(otherMutations).toEqual([]);
    expect(await listTasks(page)).toEqual([]);
    expect(await activeTimers(page)).toEqual([]);

    await loginAs(page, owner);
    await page.goto("/");
    await expectNoQueueBanner(page);

    await expect(textOf(runningNow(page), secretTask.title)).toBeVisible({
      timeout: SYNC_TIMEOUT_MS,
    });
    await expect(button(runningNow(page), `Написать заметку: ${secretTask.title}`)).toHaveText(
      "Секретная заметка",
    );
    expect(await activeTimers(page)).toMatchObject([
      { taskId: secretTask.id, note: "Секретная заметка", endedAt: null },
    ]);
    expect(await getTaskSessionsWithDuration(page, secretTask.id)).toHaveLength(1);
  });

  test("12. после выхода из аккаунта локальные данные скрыты", async ({ page, context }) => {
    await loginInZone(page, ZONE);
    const task = await createTask(page, { title: "Личная задача" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, task.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await addManualSessionOnHome(page, ZONE, {
      taskTitle: task.title,
      start: "09:00",
      end: "09:30",
      note: "Личная заметка",
    });

    await context.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname !== "/auth/logout" && MUTATION_METHODS.has(route.request().method())) {
        await route.fulfill({
          status: 503,
          headers: { "x-server-now": new Date().toISOString(), "retry-after": "60" },
          json: { error: { code: "internal_error", message: "Service unavailable" } },
        });
        return;
      }
      await route.continue();
    });

    await context.setOffline(false);
    await expectQueueBanner(page, STATUS_RETRY);

    await openAccountMenu(page);
    await button(page, "Выйти").click();

    await expect(textOf(page, task.title)).toHaveCount(0);
    await expect(textOf(page, "Личная заметка")).toHaveCount(0);
    await expectNoQueueBanner(page);
  });
});
