import { expect, test as base, type Locator, type Page } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localInput,
  localIso,
} from "./helpers/afternoon.ts";
import { archiveTask, createProject, createTask, setTimeZone } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { expectNoHorizontalScroll, PHONE_VIEWPORT } from "./helpers/layout.ts";
import {
  addManualSessionOnHome,
  deleteTaskById,
  expectNoQueueBanner,
  expectPickerTasksLoaded,
  expectQueueBanner,
  getTaskSessionsWithDuration,
  getTaskWithTotal,
  openUnsentDialog,
  queueBanner,
  STATUS_FAILED,
  STATUS_OFFLINE_SAVED,
  SYNC_TIMEOUT_MS,
  unarchiveTask,
  unsentDialog,
  unsentItem,
} from "./helpers/offline-queue.ts";
import { openPicker, pickerTrigger, startFromPicker } from "./helpers/picker.ts";
import { boxOf, expectBox, expectPx, widthOf } from "./helpers/picker-size.ts";
import {
  isControlledByServiceWorker,
  reloadOnceServiceWorkerIsActive,
  SERVICE_WORKER_TEST_TIMEOUT_MS,
} from "./helpers/service-worker.ts";
import { openTaskPage } from "./helpers/task-page.ts";
import { sessionBlock } from "./helpers/timeline.ts";
import { button, dialog, field, heading, island, textOf } from "./helpers/ui.ts";

const ZONE = afternoonZone();
const CYRILLIC = /[А-Яа-яЁё]/;
const ENGLISH_TRIGGER = "What are you doing? Pick a task and the timer starts right away";
const LOCAL_INTERVAL = "09:00–09:30";
const LOGGED_INTERVAL = "09:15–09:45";
const LOGGED_NOTE = "Повторение карточек";
const OVERLAP_REASON = "Сессии Anki пересекаются на 15 минут (09:15–09:30).";
const OVERLAP_HINT = "Исправь время сессии на устройстве.";
const REMOVE_NEW_SESSION = "С устройства удалятся эта сессия и все ее правки.";
const KEEP_LOGGED_SESSION = "В журнале останется сессия Anki с 09:15 до 09:45.";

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

async function loginBothDevices(
  page: Page,
  secondDevice: Page,
  locale: "ru" | "en" = "ru",
): Promise<void> {
  const user = await loginAs(page, { locale });
  await setTimeZone(page, ZONE.timezoneId);
  await loginAs(secondDevice, { ...user, locale });
}

async function expectOverlapComparison(modal: Locator, localNote: string): Promise<void> {
  const localLabel = await boxOf(textOf(modal, "На устройстве"));
  const loggedLabel = await boxOf(textOf(modal, "В журнале"));
  expect(localLabel.x).toBeLessThan(loggedLabel.x);
  expect(Math.abs(localLabel.y - loggedLabel.y)).toBeLessThanOrEqual(1);

  const localInterval = await boxOf(textOf(modal, LOCAL_INTERVAL));
  const loggedInterval = await boxOf(textOf(modal, LOGGED_INTERVAL));
  expect(localInterval.y).toBeGreaterThan(localLabel.y);
  expect(loggedInterval.y).toBeGreaterThan(loggedLabel.y);
  expect(localInterval.x).toBeLessThan(loggedInterval.x);
  expect((await boxOf(textOf(modal, localNote))).x).toBeLessThan(
    (await boxOf(textOf(modal, LOGGED_NOTE))).x,
  );

  await expect(textOf(modal, OVERLAP_REASON)).toBeVisible();
  await expect(textOf(modal, OVERLAP_HINT)).toBeVisible();
}

test("14. сравнение пересечения и подтверждение отмены сохраняются без сети, исправленная сессия и запись из журнала дают 40 мин", async ({
  page,
  context,
  secondDevice,
}) => {
  test.setTimeout(SERVICE_WORKER_TEST_TIMEOUT_MS);
  await loginBothDevices(page, secondDevice);
  const study = await createProject(page, { name: "Учеба", color: "blue" });
  const anki = await createTask(page, { title: "Anki", projectId: study.id });
  const run = await createTask(page, { title: "Бег" });
  const localNote = "План Anki";
  const todayDate = localDateRu(ZONE, localIso(ZONE, "09:00"));
  await page.goto("/");
  await reloadOnceServiceWorkerIsActive(page);
  expect(await isControlledByServiceWorker(page)).toBe(true);
  const summary = island(page, "Сводка за сегодня");
  await expectPickerTasksLoaded(page, anki.title, run.title);
  await expect(textOf(summary, "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: localNote,
  });
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: run.title,
    start: "10:00",
    end: "10:20",
    note: "Пробежка",
  });

  await addLocalSession(secondDevice, ZONE, anki.id, {
    start: "09:15",
    end: "09:45",
    note: LOGGED_NOTE,
  });

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);

  await expect
    .poll(() => getTaskSessionsWithDuration(page, run.id), { timeout: SYNC_TIMEOUT_MS })
    .toMatchObject([{ startedAt: utcIso("10:00"), endedAt: utcIso("10:20"), note: "Пробежка" }]);
  await expect(sessionBlock(page, anki.title, LOGGED_INTERVAL)).toBeVisible();
  await expect(sessionBlock(page, anki.title, LOCAL_INTERVAL)).toHaveCount(0);
  await expect(textOf(summary, "50 мин")).toBeVisible();
  await expect(textOf(summary, "2 сессии")).toBeVisible();

  const modal = await openUnsentDialog(page);
  await expectPx(() => widthOf(modal), 720);
  await expect(textOf(modal, anki.title)).toBeVisible();
  await expect(textOf(modal, study.name)).toBeVisible();
  await expect(textOf(modal, todayDate)).toBeVisible();
  await expectOverlapComparison(modal, localNote);
  await expectNoHorizontalScroll(page);
  const fixAction = await boxOf(button(modal, "Исправить"));
  const retryAction = await boxOf(button(modal, "Повторить"));
  const discardAction = await boxOf(button(modal, "Отменить изменение"));
  expect(fixAction.x).toBeLessThan(retryAction.x);
  expect(retryAction.x).toBeLessThan(discardAction.x);
  expect(Math.abs(fixAction.y - retryAction.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(retryAction.y - discardAction.y)).toBeLessThanOrEqual(1);

  await context.setOffline(true);
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/");
  const offlineBanner = queueBanner(reopened, STATUS_OFFLINE_SAVED);
  await expect(offlineBanner).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  await button(offlineBanner, "Посмотреть").click();
  const reopenedModal = unsentDialog(reopened);
  await expectOverlapComparison(reopenedModal, localNote);

  await button(reopenedModal, "Отменить изменение").click();
  const confirm = dialog(reopened, "Отменить изменение?");
  await expectPx(() => widthOf(confirm), 520);
  await expect(textOf(confirm, anki.title)).toBeVisible();
  await expect(textOf(confirm, study.name)).toBeVisible();
  await expect(textOf(confirm, todayDate)).toBeVisible();
  await expect(textOf(confirm, LOCAL_INTERVAL)).toBeVisible();
  await expect(textOf(confirm, localNote)).toBeVisible();
  await expect(textOf(confirm, REMOVE_NEW_SESSION)).toBeVisible();
  await expect(textOf(confirm, KEEP_LOGGED_SESSION)).toBeVisible();
  await expectNoHorizontalScroll(reopened);
  const cancel = await boxOf(button(confirm, "Отмена"));
  const discard = await boxOf(button(confirm, "Отменить изменение"));
  expect(cancel.x).toBeLessThan(discard.x);
  expect(Math.abs(cancel.y - discard.y)).toBeLessThanOrEqual(1);
  await button(confirm, "Отмена").click();
  await expect(confirm).toBeHidden();
  await expectOverlapComparison(reopenedModal, localNote);

  await context.setOffline(false);
  await expectQueueBanner(reopened, STATUS_FAILED);
  await button(reopenedModal, "Исправить").click();
  const editForm = dialog(reopened, "Сессия");
  await expect(editForm).toBeVisible();
  await expect(button(editForm, "Удалить")).toHaveCount(0);
  await expect(field(editForm, "Начало")).toHaveValue(localInput(ZONE, "09:00"));
  await expect(field(editForm, "Конец")).toHaveValue(localInput(ZONE, "09:30"));
  await expect(field(editForm, "Заметка")).toHaveValue(localNote);

  await field(editForm, "Конец").fill(localInput(ZONE, "09:10"));
  await field(editForm, "Заметка").fill("Исправлено");
  await button(editForm, "Сохранить").click();
  await expect(editForm).toBeHidden();

  await expectNoQueueBanner(reopened);
  await expect(sessionBlock(reopened, anki.title, "09:00–09:10")).toBeVisible();
  await expect(sessionBlock(reopened, anki.title, LOGGED_INTERVAL)).toBeVisible();
  const updatedSummary = island(reopened, "Сводка за сегодня");
  await expect(textOf(updatedSummary, "1 ч")).toBeVisible();
  await expect(textOf(updatedSummary, "3 сессии")).toBeVisible();

  const ankiSessions = await getTaskSessionsWithDuration(reopened, anki.id);
  expect(ankiSessions).toHaveLength(2);
  expect(ankiSessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        startedAt: utcIso("09:00"),
        endedAt: utcIso("09:10"),
        durationSec: 600,
        note: "Исправлено",
      }),
      expect.objectContaining({
        startedAt: utcIso("09:15"),
        endedAt: utcIso("09:45"),
        durationSec: 1_800,
        note: LOGGED_NOTE,
      }),
    ]),
  );
  expect(await getTaskWithTotal(reopened, anki.id)).toMatchObject({ totalSec: 2_400 });
  await openTaskPage(reopened, anki);
  await expect(textOf(reopened, "Всего: 40 мин")).toBeVisible();
  await expect(button(reopened, `Изменить сессию ${todayDate} 09:00–09:10`)).toBeVisible();
  await expect(button(reopened, `Изменить сессию ${todayDate} ${LOGGED_INTERVAL}`)).toBeVisible();
  await expect(textOf(reopened, "Исправлено")).toBeVisible();
  await expect(textOf(reopened, LOGGED_NOTE)).toBeVisible();
});

test("15. карточка архивной задачи показывает локальную сессию, причину и подсказку, после возврата и повтора сессия появляется один раз", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const run = await createTask(page, { title: "Бег" });
  const localNote = "Пробежка в парке";
  await page.goto("/");
  await expect(pickerTrigger(page)).toBeVisible();
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: run.title,
    start: "08:00",
    end: "08:40",
    note: localNote,
  });

  await archiveTask(secondDevice, run.id);

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(textOf(modal, run.title)).toBeVisible();
  await expect(textOf(modal, "08:00–08:40")).toBeVisible();
  await expect(textOf(modal, localNote)).toBeVisible();
  await expect(textOf(modal, "Задача Бег в архиве.")).toBeVisible();
  await expect(textOf(modal, "Верни задачу из архива и повтори отправку.")).toBeVisible();

  await unarchiveTask(secondDevice, run.id);
  await button(modal, "Повторить").click();

  await expectNoQueueBanner(page);
  const sessions = await getTaskSessionsWithDuration(page, run.id);
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({
    startedAt: utcIso("08:00"),
    endedAt: utcIso("08:40"),
    durationSec: 2_400,
    note: localNote,
  });
});

test("15. повторный отказ обновляет причину и не восстанавливает удалённую задачу, «Отмена» и «Закрыть» сохраняют запись, подтверждение убирает только её вместе с зависимыми правками", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  const run = await createTask(page, { title: "Бег" });
  const loggedRun = await addLocalSession(page, ZONE, run.id, {
    start: "08:00",
    end: "08:30",
    note: "Бег утром",
  });
  await page.goto("/");
  await expect(pickerTrigger(page)).toBeVisible();
  await expect(sessionBlock(page, run.title, "08:00–08:30")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: "Черновик Anki",
  });
  await sessionBlock(page, anki.title, "09:00–09:30").click();
  const dependentEdit = dialog(page, "Сессия");
  await field(dependentEdit, "Заметка").fill("Запись Anki");
  await button(dependentEdit, "Сохранить").click();
  await expect(dependentEdit).toBeHidden();

  await addManualSessionOnHome(page, ZONE, {
    taskTitle: run.title,
    start: "10:00",
    end: "10:30",
    note: "Запись Бег",
  });

  await archiveTask(secondDevice, anki.id);
  await archiveTask(secondDevice, run.id);

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);

  const modal = await openUnsentDialog(page);
  const ankiItem = unsentItem(modal, anki.title);
  const runItem = unsentItem(modal, run.title);
  await expect(ankiItem).toBeVisible();
  await expect(runItem).toBeVisible();
  await expect(ankiItem).toContainText("Запись Anki");
  const archivedReason = "Задача Anki в архиве.";
  await expect(textOf(ankiItem, archivedReason)).toBeVisible();

  await deleteTaskById(secondDevice, anki.id);
  const [retryResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/tasks/${anki.id}/sessions`,
      { timeout: SYNC_TIMEOUT_MS },
    ),
    button(ankiItem, "Повторить").click(),
  ]);
  expect(retryResponse.status()).toBe(404);
  await expect(textOf(ankiItem, archivedReason)).toHaveCount(0);
  await expect(ankiItem).toContainText(anki.title);
  await expect(ankiItem).toContainText(LOCAL_INTERVAL);
  await expect(ankiItem).toContainText("Запись Anki");
  expect((await page.request.get(`/api/tasks/${anki.id}`)).status()).toBe(404);

  await button(ankiItem, "Отменить изменение").click();
  const confirmClose = dialog(page, "Отменить изменение?");
  await expect(confirmClose).toBeVisible();
  await button(confirmClose, "Закрыть").click();
  await expect(confirmClose).toBeHidden();
  await expect(ankiItem).toBeVisible();

  await button(ankiItem, "Отменить изменение").click();
  const confirm = dialog(page, "Отменить изменение?");
  await expect(confirm).toBeVisible();
  await expect(textOf(confirm, anki.title)).toBeVisible();
  await expect(textOf(confirm, "Запись Anki")).toBeVisible();
  await expect(textOf(confirm, "Запись Бег")).toHaveCount(0);
  await button(confirm, "Отмена").click();
  await expect(confirm).toBeHidden();
  await expect(ankiItem).toBeVisible();

  await page.reload();
  await expectQueueBanner(page, STATUS_FAILED);

  const reloadedModal = await openUnsentDialog(page);
  const reloadedAnki = unsentItem(reloadedModal, anki.title);
  const reloadedRun = unsentItem(reloadedModal, run.title);
  await expect(reloadedAnki).toBeVisible();
  await expect(reloadedAnki).toContainText("Запись Anki");
  await expect(reloadedRun).toBeVisible();

  await button(reloadedAnki, "Отменить изменение").click();
  const confirmRemove = dialog(page, "Отменить изменение?");
  await expect(confirmRemove).toBeVisible();
  await button(confirmRemove, "Отменить изменение").click();
  await expect(confirmRemove).toBeHidden();

  await expect(reloadedAnki).toHaveCount(0);
  await expect(reloadedRun).toBeVisible();
  await expect(reloadedRun).toContainText("Запись Бег");
  await button(reloadedModal, "Закрыть").click();
  await expect(reloadedModal).toBeHidden();
  await expectQueueBanner(page, STATUS_FAILED);
  expect(await getTaskSessionsWithDuration(page, run.id)).toMatchObject([
    { id: loggedRun.id, note: "Бег утром" },
  ]);

  const finalModal = await openUnsentDialog(page);
  await expect(textOf(finalModal, "Запись Anki")).toHaveCount(0);
  await button(finalModal, "Отменить изменение").click();
  const confirmLast = dialog(page, "Отменить изменение?");
  await button(confirmLast, "Отменить изменение").click();
  await expect(confirmLast).toBeHidden();
  await expectNoQueueBanner(page);
});

test("14, 15. для отклоненного офлайн-таймера в «Неотправленных изменениях» видно «идет»", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, anki.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await startFromPicker(page, anki.title);
  await archiveTask(secondDevice, anki.id);

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(modal).toContainText(anki.title);
  await expect(modal).toContainText("идет");
});

test("14, 15. при ширине 390 px сравнение в двух колонках, оба диалога по 358 px и кнопки доступны без горизонтальной прокрутки", async ({
  page,
  context,
  secondDevice,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  const localNote = "Повторил слова из вчерашнего урока и записал примеры для следующего занятия.";
  await page.goto("/");
  await expectPickerTasksLoaded(page, anki.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: localNote,
  });
  await addLocalSession(secondDevice, ZONE, anki.id, {
    start: "09:15",
    end: "09:45",
    note: LOGGED_NOTE,
  });

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);
  await expectNoHorizontalScroll(page);

  await context.setOffline(true);
  const offlineWithFailed = queueBanner(page, STATUS_OFFLINE_SAVED);
  await expect(offlineWithFailed).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  const viewOffline = button(offlineWithFailed, "Посмотреть");
  await expect(viewOffline).toBeVisible();
  await expect(viewOffline).toBeEnabled();
  await viewOffline.click();

  const modal = unsentDialog(page);
  await expectBox(modal, { x: 16, width: 358 });
  await expectOverlapComparison(modal, localNote);
  const note = await boxOf(textOf(modal, localNote));
  const modalBox = await boxOf(modal);
  expect(note.x + note.width).toBeLessThanOrEqual(modalBox.x + modalBox.width);
  expect(note.height).toBeGreaterThan((await boxOf(textOf(modal, "На устройстве"))).height);
  const fixAction = await boxOf(button(modal, "Исправить"));
  const retryAction = await boxOf(button(modal, "Повторить"));
  const discardAction = await boxOf(button(modal, "Отменить изменение"));
  expect(fixAction.height).toBeGreaterThanOrEqual(44);
  expect(retryAction.height).toBeGreaterThanOrEqual(44);
  expect(discardAction.height).toBeGreaterThanOrEqual(44);
  expect(fixAction.x).toBeLessThan(retryAction.x);
  expect(Math.abs(fixAction.y - retryAction.y)).toBeLessThanOrEqual(1);
  expect(discardAction.y).toBeGreaterThan(fixAction.y);
  await expectNoHorizontalScroll(page);

  await button(modal, "Отменить изменение").click();
  const confirm = dialog(page, "Отменить изменение?");
  await expectBox(confirm, { x: 16, width: 358 });
  await expect(textOf(confirm, localNote)).toBeVisible();
  await expect(textOf(confirm, REMOVE_NEW_SESSION)).toBeVisible();
  await expect(textOf(confirm, KEEP_LOGGED_SESSION)).toBeVisible();
  const discard = await boxOf(button(confirm, "Отменить изменение"));
  const cancel = await boxOf(button(confirm, "Отмена"));
  expect(discard.height).toBeGreaterThanOrEqual(44);
  expect(cancel.height).toBeGreaterThanOrEqual(44);
  expect(discard.y).toBeLessThan(cancel.y);
  expect(discard.x).toBe(cancel.x);
  expect(discard.width).toBe(cancel.width);
  await expectNoHorizontalScroll(page);
  await button(confirm, "Отмена").click();
  await expect(confirm).toBeHidden();
});

test("14, 15. при locale en плашка и диалог неотправленных изменений без кириллицы, действия доступны", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice, "en");
  const anki = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expect(heading(page, "Today's summary")).toBeVisible();
  await openPicker(page, ENGLISH_TRIGGER);
  await expect(button(page, "No project")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(pickerTrigger(page, ENGLISH_TRIGGER)).toBeVisible();

  await context.setOffline(true);
  const banner = page.getByRole("status").filter({ hasText: /\S/ });
  await expect(banner).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  const emptyText = await banner.innerText();
  expect(emptyText.trim()).not.toBe("");
  expect(emptyText).not.toMatch(CYRILLIC);

  await openPicker(page, ENGLISH_TRIGGER);
  await button(page, "No project").click();
  await button(page, "Start timer: Anki").click();

  await expect.poll(async () => (await banner.innerText()).trim()).not.toBe(emptyText.trim());
  const savedText = await banner.innerText();
  expect(savedText).not.toMatch(CYRILLIC);

  await archiveTask(secondDevice, anki.id);
  await context.setOffline(false);

  const viewButton = banner.getByRole("button");
  await expect(viewButton).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  expect(await banner.innerText()).not.toMatch(CYRILLIC);

  await viewButton.click();
  const modal = page.getByRole("dialog");
  await expect(modal).toBeVisible();
  await expect(modal).toContainText("Anki");
  await expect(modal).not.toContainText(CYRILLIC);
  await expect(button(modal, "Close")).toBeVisible();
  await expectNoHorizontalScroll(page);

  await page.setViewportSize(PHONE_VIEWPORT);
  await expectBox(modal, { x: 16, width: 358 });
  await expect(modal).toContainText("Anki");
  await expect(modal).not.toContainText(CYRILLIC);
  await expect(button(modal, "Close")).toBeVisible();
  await expectNoHorizontalScroll(page);
});
