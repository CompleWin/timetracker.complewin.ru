import { expect, test as base, type Page } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localInput,
  localIso,
  loginInZone,
} from "./helpers/afternoon.ts";
import { activeTimers, createTask, pinTask, setTimeZone, startTimer } from "./helpers/api.ts";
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
  selectTaskInSessionDialog,
  STATUS_OFFLINE_EMPTY,
  STATUS_OFFLINE_SAVED,
  waitRealMs,
} from "./helpers/offline-queue.ts";
import {
  foundTasks,
  openPicker,
  pickerTrigger,
  projectTree,
  searchTasks,
  startFromPicker,
  startTimerButton,
  stopTimerButton,
} from "./helpers/picker.ts";
import { openTaskPage } from "./helpers/task-page.ts";
import { sessionBlock } from "./helpers/timeline.ts";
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
const ANY_RUNNING_REGION = /^Сейчас ид/;
const SHORT_RUN_SEC = 2;
const STORAGE_ERROR = "Не удалось сохранить на устройстве";

type WindowWithIdbPatch = Window & {
  __sttOriginalIdbPut?: typeof IDBObjectStore.prototype.put;
  __sttOriginalIdbAdd?: typeof IDBObjectStore.prototype.add;
};

async function failIndexedDbWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as WindowWithIdbPatch;
    if (win.__sttOriginalIdbPut === undefined) {
      win.__sttOriginalIdbPut = IDBObjectStore.prototype.put;
      win.__sttOriginalIdbAdd = IDBObjectStore.prototype.add;
    }
    const aborted = new WeakSet<IDBTransaction>();
    const abortOnce = (transaction: IDBTransaction): void => {
      if (aborted.has(transaction)) return;
      aborted.add(transaction);
      transaction.abort();
    };
    const originalPut = win.__sttOriginalIdbPut;
    if (originalPut !== undefined) {
      IDBObjectStore.prototype.put = function put(
        ...args: Parameters<typeof IDBObjectStore.prototype.put>
      ) {
        const request = originalPut.apply(this, args);
        abortOnce(this.transaction);
        return request;
      };
    }
    const originalAdd = win.__sttOriginalIdbAdd;
    if (originalAdd !== undefined) {
      IDBObjectStore.prototype.add = function add(
        ...args: Parameters<typeof IDBObjectStore.prototype.add>
      ) {
        const request = originalAdd.apply(this, args);
        abortOnce(this.transaction);
        return request;
      };
    }
  });
}

async function restoreIndexedDbWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as WindowWithIdbPatch;
    if (win.__sttOriginalIdbPut !== undefined) {
      IDBObjectStore.prototype.put = win.__sttOriginalIdbPut;
    }
    if (win.__sttOriginalIdbAdd !== undefined) {
      IDBObjectStore.prototype.add = win.__sttOriginalIdbAdd;
    }
  });
}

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

test.describe("Офлайн-таймеры и ручной ввод", () => {
  test.beforeEach(async ({ page }) => {
    await loginInZone(page, ZONE);
  });

  test("2. без сети запустили и остановили таймер: до подключения сессия на шкале и плашка сохранения, после подключения и перезагрузки одна запись на сервере", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, anki.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await startFromPicker(page, anki.title);

    const running = runningNow(page);
    const clock = clockIn(running);
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);
    await expect.poll(() => readClockSec(clock)).toBeGreaterThanOrEqual(SHORT_RUN_SEC);

    await stopTimerButton(running, anki.title).click();

    await expect(running).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Изменить сессию Anki, / })).toHaveCount(1);
    await expect(textOf(island(page, "Сводка за сегодня"), "1 сессия")).toBeVisible();
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    const startRequests: string[] = [];
    const onRequest = (request: { method(): string; url(): string }) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === "POST" && pathname === `/api/tasks/${anki.id}/start`) {
        startRequests.push(pathname);
      }
    };
    page.on("request", onRequest);

    await context.setOffline(false);
    await expectNoQueueBanner(page);
    page.off("request", onRequest);

    expect(startRequests).toEqual([]);
    expect(await activeTimers(page)).toEqual([]);

    await page.reload();
    await expect(page.getByRole("button", { name: /^Изменить сессию Anki, / })).toHaveCount(1);
    const sessions = await getTaskSessionsWithDuration(page, anki.id);
    expect(sessions).toHaveLength(1);
    const [saved] = sessions;
    if (saved === undefined || saved.endedAt === null) {
      throw new Error("Expected a completed session after reconnect");
    }
    expect(saved.durationSec).toBeGreaterThanOrEqual(SHORT_RUN_SEC);
    expect(await getTaskWithTotal(page, anki.id)).toMatchObject({
      runningSessionId: null,
      totalSec: saved.durationSec,
    });
  });

  test("2. без сети запустили таймер без остановки: после подключения и перезагрузки продолжает идти тот же таймер с исходным началом", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expectPickerTasksLoaded(page, anki.title);
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await startFromPicker(page, anki.title);

    const clock = clockIn(runningNow(page));
    await expect.poll(() => readClockSec(clock)).toBeGreaterThanOrEqual(SHORT_RUN_SEC);
    const elapsedOfflineSec = await readClockSec(clock);

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    await page.reload();
    const running = runningNow(page);
    await expect(textOf(running, anki.title)).toBeVisible();
    await expectClockTicks(clockIn(running));
    expect(await readClockSec(clockIn(running))).toBeGreaterThanOrEqual(elapsedOfflineSec);
    const active = await activeTimers(page);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ taskId: anki.id, endedAt: null });
    expect(Date.now() - Date.parse(active[0]?.startedAt ?? "")).toBeGreaterThanOrEqual(
      SHORT_RUN_SEC * 1_000,
    );
  });

  test("4. без сети добавили сессию 09:00–09:30 «Черновик» и до подключения изменили на 09:05–09:45 «Готово»: одна сессия 40 мин на устройстве и сервере", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    const summary = island(page, "Сводка за сегодня");
    const summaryParagraphs = summary.getByRole("paragraph");
    await expectPickerTasksLoaded(page, anki.title);
    await expect(textOf(summary, "0 сессий")).toBeVisible();

    await context.setOffline(true);
    await addManualSessionOnHome(page, ZONE, {
      taskTitle: anki.title,
      start: "09:00",
      end: "09:30",
      note: "Черновик",
    });

    await expect(sessionBlock(page, anki.title, "09:00–09:30")).toBeVisible();
    await expect(summaryParagraphs.filter({ hasText: /^30 мин$/ })).toBeVisible();
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    await sessionBlock(page, anki.title, "09:00–09:30").click();
    const editForm = dialog(page, "Сессия");
    await expect(field(editForm, "Заметка")).toHaveValue("Черновик");
    await field(editForm, "Начало").fill(localInput(ZONE, "09:05"));
    await field(editForm, "Конец").fill(localInput(ZONE, "09:45"));
    await field(editForm, "Заметка").fill("Готово");
    await button(editForm, "Сохранить").click();
    await expect(editForm).toBeHidden();

    await expect(sessionBlock(page, anki.title, "09:05–09:45")).toBeVisible();
    await expect(sessionBlock(page, anki.title, "09:00–09:30")).toHaveCount(0);
    await expect(summaryParagraphs.filter({ hasText: /^40 мин$/ })).toBeVisible();
    await expect(textOf(summary, "1 сессия")).toBeVisible();

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      {
        startedAt: utcIso("09:05"),
        endedAt: utcIso("09:45"),
        durationSec: 2_400,
        note: "Готово",
      },
    ]);

    await page.reload();
    await expect(sessionBlock(page, anki.title, "09:05–09:45")).toBeVisible();
    await expect(summaryParagraphs.filter({ hasText: /^40 мин$/ })).toBeVisible();
  });

  test("4. на загруженной странице задачи без сети можно добавить сессию 09:00–09:30 и исправить её на 09:05–09:45 «Готово»", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await openTaskPage(page, anki);
    const todayDate = localDateRu(ZONE, localIso(ZONE, "09:00"));
    await expect(textOf(page, "Всего: 0 мин")).toBeVisible();
    await expect(heading(page, "Сессии")).toBeVisible();
    await expect(button(page, "Добавить сессию")).toBeEnabled();

    await context.setOffline(true);
    await button(page, "Добавить сессию").click();
    const createForm = dialog(page, "Новая сессия");
    await field(createForm, "Начало").fill(localInput(ZONE, "09:00"));
    await field(createForm, "Конец").fill(localInput(ZONE, "09:30"));
    await field(createForm, "Заметка").fill("Черновик");
    await button(createForm, "Сохранить").click();
    await expect(createForm).toBeHidden();

    const initialRow = button(page, `Изменить сессию ${todayDate} 09:00–09:30`);
    await expect(initialRow).toBeVisible();
    await expect(textOf(page, "Всего: 30 мин")).toBeVisible();
    await expect(textOf(page, "Черновик")).toBeVisible();
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    await initialRow.click();
    const editForm = dialog(page, "Сессия");
    await field(editForm, "Начало").fill(localInput(ZONE, "09:05"));
    await field(editForm, "Конец").fill(localInput(ZONE, "09:45"));
    await field(editForm, "Заметка").fill("Готово");
    await button(editForm, "Сохранить").click();
    await expect(editForm).toBeHidden();

    const updatedRow = button(page, `Изменить сессию ${todayDate} 09:05–09:45`);
    await expect(updatedRow).toBeVisible();
    await expect(initialRow).toHaveCount(0);
    await expect(textOf(page, "Всего: 40 мин")).toBeVisible();
    await expect(textOf(page, "Готово")).toBeVisible();

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      {
        startedAt: utcIso("09:05"),
        endedAt: utcIso("09:45"),
        durationSec: 2_400,
        note: "Готово",
      },
    ]);

    await page.reload();
    await expect(updatedRow).toBeVisible();
    await expect(textOf(page, "Всего: 40 мин")).toBeVisible();
    await expect(textOf(page, "Готово")).toBeVisible();
  });

  test("5. без сети ввели заметку у идущего таймера и сразу остановили его: «Сохранено» скрыто до подключения, текст доступен в диалоге и после отправки", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const started = await startTimer(page, anki.id);
    await editSessionById(page, started.id, { startedAt: localIso(ZONE, "10:00") });
    await page.goto("/");
    const running = runningNow(page);
    await expect(stopTimerButton(running, anki.title)).toBeVisible();
    await expect(sessionBlock(page, anki.title, "10:00–идёт")).toBeVisible();

    await context.setOffline(true);
    await button(running, "Написать заметку: Anki").click();
    const noteInput = running.getByLabel("Заметка: Anki", { exact: true });
    await noteInput.fill("Повторил 30 карточек");
    await expect(textOf(running, "Сохранено")).toBeHidden();

    await stopTimerButton(running, anki.title).click();
    await expect(running).toHaveCount(0);
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    const stoppedBlock = page.getByRole("button", { name: /^Изменить сессию Anki, 10:00–/ });
    await stoppedBlock.click();
    const form = dialog(page, "Сессия");
    await expect(field(form, "Заметка")).toHaveValue("Повторил 30 карточек");
    await button(form, "Закрыть").click();
    await expect(form).toBeHidden();

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      { id: started.id, note: "Повторил 30 карточек" },
    ]);
    await page.reload();
    await stoppedBlock.click();
    await expect(field(dialog(page, "Сессия"), "Заметка")).toHaveValue("Повторил 30 карточек");
  });

  test("5. без сети очистили заметку и остановили идущий таймер через поле «Конец»: сохраняются пустой текст и введённое время", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const started = await startTimer(page, anki.id);
    await editSessionById(page, started.id, {
      startedAt: localIso(ZONE, "10:00"),
      note: "Старая заметка",
    });
    await page.goto("/");
    const runningBlock = sessionBlock(page, anki.title, "10:00–идёт");
    await expect(stopTimerButton(runningNow(page), anki.title)).toBeVisible();
    await expect(runningBlock).toBeVisible();

    await context.setOffline(true);
    await runningBlock.click();
    const form = dialog(page, "Сессия");
    await expect(field(form, "Заметка")).toHaveValue("Старая заметка");
    await field(form, "Заметка").fill("");
    await field(form, "Конец").fill(localInput(ZONE, "10:25"));
    await button(form, "Сохранить").click();
    await expect(form).toBeHidden();

    await expect(runningNow(page)).toHaveCount(0);
    await expect(sessionBlock(page, anki.title, "10:00–10:25")).toBeVisible();
    await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

    await context.setOffline(false);
    await expectNoQueueBanner(page);

    expect(await activeTimers(page)).toEqual([]);
    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      {
        id: started.id,
        startedAt: utcIso("10:00"),
        endedAt: utcIso("10:25"),
        durationSec: 1_500,
        note: "",
      },
    ]);
  });

  test("5. очистка заметки в «Сессия» без сети не перекрывается предыдущей подтверждённой заметкой таймера", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const started = await startTimer(page, anki.id);
    await editSessionById(page, started.id, { startedAt: localIso(ZONE, "10:00") });
    await page.goto("/");
    const runningBlock = sessionBlock(page, anki.title, "10:00–идёт");
    const active = runningNow(page);
    await expect(runningBlock).toBeVisible();

    const holdReads = deferred();
    await context.route(urlMatching("/api/sessions"), async (route) => {
      if (route.request().method() === "GET") await holdReads.promise;
      await route.continue();
    });

    try {
      await button(active, "Написать заметку: Anki").click();
      const noteField = active.getByLabel("Заметка: Anki", { exact: true });
      await noteField.fill("Черновик");
      await expect(textOf(active, "Сохранено")).toBeVisible();
      await noteField.press("Enter");

      await context.setOffline(true);
      await runningBlock.click();
      const form = dialog(page, "Сессия");
      await expect(field(form, "Заметка")).toHaveValue("Черновик");
      await field(form, "Заметка").fill("");
      await field(form, "Конец").fill(localInput(ZONE, "10:25"));
      await button(form, "Сохранить").click();
      await expect(form).toBeHidden();

      const stoppedBlock = sessionBlock(page, anki.title, "10:00–10:25");
      await stoppedBlock.click();
      await expect(field(dialog(page, "Сессия"), "Заметка")).toHaveValue("");
      await button(dialog(page, "Сессия"), "Закрыть").click();

      await context.setOffline(false);
      holdReads.resolve();
      await expectNoQueueBanner(page);
      expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
        { id: started.id, note: "" },
      ]);
    } finally {
      holdReads.resolve();
      await context.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("13. без сети конец раньше начала и пересечение с известной сессией показывают ошибки и не добавляют запись в очередь", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const existing = await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "11:00" });
    await page.goto("/");
    await expect(pickerTrigger(page)).toBeVisible();
    await expect(sessionBlock(page, anki.title, "10:00–11:00")).toBeVisible();

    await context.setOffline(true);
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

    await button(page, "Добавить вручную").click();
    const form = dialog(page, "Новая сессия");
    await selectTaskInSessionDialog(form, anki.title);
    await field(form, "Начало").fill(localInput(ZONE, "12:00"));
    await field(form, "Конец").fill(localInput(ZONE, "11:30"));
    await button(form, "Сохранить").click();

    await expect(textOf(form, "Конец должен быть позже начала")).toBeVisible();
    await expect(form).toBeVisible();
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

    await field(form, "Начало").fill(localInput(ZONE, "10:30"));
    await field(form, "Конец").fill(localInput(ZONE, "11:30"));
    await button(form, "Сохранить").click();

    await expect(textOf(form, "Пересекается с другой сессией этой задачи")).toBeVisible();
    await expect(form).toBeVisible();
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

    await button(form, "Закрыть").click();
    await context.setOffline(false);
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([{ id: existing.id }]);
  });

  test("13. при ошибке записи в IndexedDB в диалогах «Новая сессия» и «Сессия» виден alert «Не удалось сохранить на устройстве», данные и ввод сохраняются, новой записи в очереди нет", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const existing = await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "11:00" });
    await page.goto("/");
    await expect(pickerTrigger(page)).toBeVisible();
    await expect(sessionBlock(page, anki.title, "10:00–11:00")).toBeVisible();

    await context.setOffline(true);
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

    await button(page, "Добавить вручную").click();
    const createForm = dialog(page, "Новая сессия");
    await selectTaskInSessionDialog(createForm, anki.title);
    await field(createForm, "Начало").fill(localInput(ZONE, "09:00"));
    await field(createForm, "Конец").fill(localInput(ZONE, "09:30"));
    await field(createForm, "Заметка").fill("Не записалось");

    await failIndexedDbWrites(page);
    try {
      await button(createForm, "Сохранить").click();

      await expect(createForm).toBeVisible();
      await expect(createForm.getByRole("alert")).toContainText(STORAGE_ERROR);
      await expect(field(createForm, "Начало")).toHaveValue(localInput(ZONE, "09:00"));
      await expect(field(createForm, "Начало")).toBeEnabled();
      await expect(field(createForm, "Конец")).toHaveValue(localInput(ZONE, "09:30"));
      await expect(field(createForm, "Конец")).toBeEnabled();
      await expect(field(createForm, "Заметка")).toHaveValue("Не записалось");
      await expect(field(createForm, "Заметка")).toBeEnabled();
      await expect(textOf(createForm, "Сохранено")).toHaveCount(0);
      await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);
      await expect(sessionBlock(page, anki.title, "09:00–09:30")).toHaveCount(0);

      await button(createForm, "Закрыть").click();
      await expect(createForm).toBeHidden();

      await sessionBlock(page, anki.title, "10:00–11:00").click();
      const editForm = dialog(page, "Сессия");
      await field(editForm, "Конец").fill(localInput(ZONE, "10:45"));
      await field(editForm, "Заметка").fill("Правка не сохранилась");
      await button(editForm, "Сохранить").click();

      await expect(editForm).toBeVisible();
      await expect(editForm.getByRole("alert")).toContainText(STORAGE_ERROR);
      await expect(field(editForm, "Конец")).toHaveValue(localInput(ZONE, "10:45"));
      await expect(field(editForm, "Конец")).toBeEnabled();
      await expect(field(editForm, "Заметка")).toHaveValue("Правка не сохранилась");
      await expect(field(editForm, "Заметка")).toBeEnabled();
      await expect(textOf(editForm, "Сохранено")).toHaveCount(0);
      await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);
      await expect(sessionBlock(page, anki.title, "10:00–11:00")).toBeVisible();
      await expect(sessionBlock(page, anki.title, "10:00–10:45")).toHaveCount(0);

      await button(editForm, "Закрыть").click();
      await expect(editForm).toBeHidden();
    } finally {
      await restoreIndexedDbWrites(page);
    }

    await context.setOffline(false);
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      { id: existing.id, startedAt: utcIso("10:00"), endedAt: utcIso("11:00"), note: "" },
    ]);
  });

  test("13. при ошибке записи в IndexedDB вне диалога на главной и странице задачи видна закрываемая плашка alert «Не удалось сохранить на устройстве», действие не выполняется", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await page.goto("/");
    await expect(pickerTrigger(page)).toBeVisible();
    await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

    const storageAlert = page.getByRole("alert").filter({ hasText: STORAGE_ERROR });

    await context.setOffline(true);
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);
    await failIndexedDbWrites(page);
    try {
      await searchTasks(page, anki.title);
      await startTimerButton(foundTasks(page), anki.title).click();

      await expect(storageAlert).toBeVisible();
      await expect(runningNow(page)).toHaveCount(0);
      await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);
      await button(storageAlert, "Скрыть").click();
      await expect(storageAlert).toHaveCount(0);
    } finally {
      await restoreIndexedDbWrites(page);
    }

    await context.setOffline(false);
    await openTaskPage(page, anki);
    await expect(startTimerButton(page, anki.title)).toBeEnabled();
    await context.setOffline(true);
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

    await failIndexedDbWrites(page);
    try {
      await startTimerButton(page, anki.title).click();

      await expect(storageAlert).toBeVisible();
      await expect(stopTimerButton(page, anki.title)).toHaveCount(0);
      await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);
      await button(storageAlert, "Скрыть").click();
      await expect(storageAlert).toHaveCount(0);
    } finally {
      await restoreIndexedDbWrites(page);
    }

    await context.setOffline(false);
    expect(await activeTimers(page)).toEqual([]);
  });

  test("13. при ошибке записи заметки идущего таймера в IndexedDB текст не остаётся видимым на кнопке, шкале и в диалоге «Сессия»", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    const started = await startTimer(page, anki.id);
    await editSessionById(page, started.id, { startedAt: utcIso("10:00") });
    await page.goto("/");
    const active = runningNow(page);
    const noteButton = button(active, "Написать заметку: Anki");
    const runningBlock = sessionBlock(page, anki.title, "10:00–идёт");
    await expect(noteButton).toHaveText("Заметка");
    await expect(runningBlock).toBeVisible();

    const storageAlert = page.getByRole("alert").filter({ hasText: STORAGE_ERROR });
    await context.setOffline(true);
    await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

    await failIndexedDbWrites(page);
    try {
      await noteButton.click();
      const noteField = active.getByLabel("Заметка: Anki", { exact: true });
      await noteField.fill("Черновик");
      await noteField.press("Enter");

      await expect(storageAlert).toBeVisible();
      await expect(noteButton).toHaveText("Заметка");
      await expectQueueBanner(page, STATUS_OFFLINE_EMPTY);

      await runningBlock.click();
      const form = dialog(page, "Сессия");
      await expect(field(form, "Заметка")).toHaveValue("");
      await button(form, "Закрыть").click();
      await expect(form).toBeHidden();

      await button(storageAlert, "Скрыть").click();
      await expect(storageAlert).toHaveCount(0);

      await noteButton.click();
      await expect(noteField).toHaveValue("");
      await noteField.fill("Автосейв");
      await expect(storageAlert).toBeVisible();
      await expect(noteField).toHaveValue("Автосейв");
      await noteField.press("Enter");
      await expect(noteButton).toHaveText("Заметка");
    } finally {
      await restoreIndexedDbWrites(page);
    }

    await context.setOffline(false);
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(page, anki.id)).toMatchObject([
      { id: started.id, note: "" },
    ]);
  });

  test("1. без сети строки и закреплённые чипы в панели выбора не объявляют контекстное меню", async ({
    page,
    context,
  }) => {
    const anki = await createTask(page, { title: "Anki" });
    await pinTask(page, anki.id);
    await page.goto("/");
    await expectPickerTasksLoaded(page, anki.title);

    await openPicker(page);
    const pinnedGroup = page.getByRole("group", { name: "Закреплённые", exact: true });
    const pinnedChip = startTimerButton(pinnedGroup, anki.title);
    await button(projectTree(page), "Без проекта").click();
    const rowButton = startTimerButton(projectTree(page), anki.title);
    await expect(pinnedChip).toHaveAttribute("aria-haspopup", "menu");
    await expect(pinnedChip).toHaveAttribute("aria-keyshortcuts", "Shift+F10");
    await expect(rowButton).toHaveAttribute("aria-haspopup", "menu");
    await expect(rowButton).toHaveAttribute("aria-keyshortcuts", "Shift+F10");

    await context.setOffline(true);
    await expect(pinnedChip).not.toHaveAttribute("aria-haspopup");
    await expect(pinnedChip).not.toHaveAttribute("aria-keyshortcuts");
    await expect(rowButton).not.toHaveAttribute("aria-haspopup");
    await expect(rowButton).not.toHaveAttribute("aria-keyshortcuts");
  });
});

test("3. А запущен с сетью, Б без сети, «Остановить все» без сети, В запущен на другом устройстве: после подключения А и Б закончены до старта В, В идёт", async ({
  page,
  context,
  secondDevice,
}) => {
  const user = await loginAs(page);
  await setTimeZone(page, ZONE.timezoneId);
  await loginAs(secondDevice, user);

  const taskA = await createTask(page, { title: "Задача А" });
  const taskB = await createTask(page, { title: "Задача Б" });
  const taskC = await createTask(page, { title: "Задача В" });
  await startTimer(page, taskA.id);
  await page.goto("/");
  await expect(pickerTrigger(page)).toBeVisible();
  await expect(textOf(runningNow(page), taskA.title)).toBeVisible();

  await context.setOffline(true);
  await startFromPicker(page, taskB.title);

  const running = region(page, "Сейчас идут · 2");
  await expect(textOf(running, taskA.title)).toBeVisible();
  await expect(textOf(running, taskB.title)).toBeVisible();
  await waitRealMs(1_100);

  await button(running, "Остановить все").click();
  await expect(page.getByRole("region", { name: ANY_RUNNING_REGION })).toHaveCount(0);
  await expectQueueBanner(page, STATUS_OFFLINE_SAVED);

  await waitRealMs(1_500);
  const startedC = await startTimer(secondDevice, taskC.id);

  await context.setOffline(false);
  await expectNoQueueBanner(page);

  await expect
    .poll(() => activeTimers(page))
    .toMatchObject([{ id: startedC.id, taskId: taskC.id, endedAt: null }]);

  const [sessionA] = await getTaskSessionsWithDuration(page, taskA.id);
  const [sessionB] = await getTaskSessionsWithDuration(page, taskB.id);
  expect(sessionA?.endedAt).not.toBeNull();
  expect(sessionB?.endedAt).not.toBeNull();
  expect(Date.parse(sessionA?.endedAt ?? "")).toBeLessThan(Date.parse(startedC.startedAt));
  expect(Date.parse(sessionB?.endedAt ?? "")).toBeLessThan(Date.parse(startedC.startedAt));
});
