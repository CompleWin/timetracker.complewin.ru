import { expect, test as base, type Page } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localInput,
  localIso,
} from "./helpers/afternoon.ts";
import { archiveTask, createTask, listTasks, setTimeZone } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { expectNoHorizontalScroll, PHONE_VIEWPORT } from "./helpers/layout.ts";
import {
  addManualSessionOnHome,
  deleteTaskById,
  expectNoQueueBanner,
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
import { openPicker, startFromPicker } from "./helpers/picker.ts";
import { sessionBlock } from "./helpers/timeline.ts";
import { button, dialog, field, island, textOf } from "./helpers/ui.ts";

const ZONE = afternoonZone();
const CYRILLIC = /[А-Яа-яЁё]/;
const ENGLISH_TRIGGER = "What are you doing? Pick a task and the timer starts right away";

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

test("14. пересечение с сессией другого устройства: независимая запись отправляется, в итогах серверная версия, «Исправить» меняет конец на 09:10 и заметку, итог 40 мин", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  const run = await createTask(page, { title: "Бег" });
  await page.goto("/");

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: "План Anki",
  });
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: run.title,
    start: "10:00",
    end: "10:20",
    note: "Пробежка",
  });

  await addLocalSession(secondDevice, ZONE, anki.id, { start: "09:15", end: "09:45" });

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);

  expect(await getTaskSessionsWithDuration(page, run.id)).toMatchObject([
    { startedAt: utcIso("10:00"), endedAt: utcIso("10:20"), note: "Пробежка" },
  ]);
  const summary = island(page, "Сводка за сегодня");
  await expect(sessionBlock(page, anki.title, "09:15–09:45")).toBeVisible();
  await expect(sessionBlock(page, anki.title, "09:00–09:30")).toHaveCount(0);
  await expect(textOf(summary, "50 мин")).toBeVisible();
  await expect(textOf(summary, "2 сессии")).toBeVisible();

  const modal = await openUnsentDialog(page);
  const todayDate = localDateRu(ZONE, localIso(ZONE, "09:00"));
  await expect(modal).toContainText(anki.title);
  await expect(modal).toContainText(todayDate);
  await expect(modal).toContainText("09:00");
  await expect(modal).toContainText("09:30");
  await expect(modal).toContainText("План Anki");
  await expect(modal).toContainText("Пересекается с другой сессией этой задачи");

  await button(modal, "Исправить").click();
  const editForm = dialog(page, "Сессия");
  await expect(editForm).toBeVisible();
  await expect(button(editForm, "Удалить")).toHaveCount(0);
  await expect(field(editForm, "Начало")).toHaveValue(localInput(ZONE, "09:00"));
  await expect(field(editForm, "Конец")).toHaveValue(localInput(ZONE, "09:30"));
  await expect(field(editForm, "Заметка")).toHaveValue("План Anki");

  await field(editForm, "Конец").fill(localInput(ZONE, "09:10"));
  await field(editForm, "Заметка").fill("Исправлено");
  await button(editForm, "Сохранить").click();
  await expect(editForm).toBeHidden();

  await expectNoQueueBanner(page);
  await expect(sessionBlock(page, anki.title, "09:00–09:10")).toBeVisible();
  await expect(sessionBlock(page, anki.title, "09:15–09:45")).toBeVisible();
  await expect(textOf(summary, "1 ч")).toBeVisible();
  await expect(textOf(summary, "3 сессии")).toBeVisible();

  const ankiSessions = await getTaskSessionsWithDuration(page, anki.id);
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
      }),
    ]),
  );
  expect(await getTaskWithTotal(page, anki.id)).toMatchObject({ totalSec: 2_400 });
});

test("15. задачу перенесли в архив до отправки: после отказа, возврата из архива и «Повторить» сессия появляется один раз", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  await page.goto("/");

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: "До архива",
  });

  await archiveTask(secondDevice, anki.id);

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);

  await unarchiveTask(secondDevice, anki.id);

  const modal = await openUnsentDialog(page);
  await button(modal, "Повторить").click();

  await expectNoQueueBanner(page);
  const sessions = await getTaskSessionsWithDuration(page, anki.id);
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({
    startedAt: utcIso("09:00"),
    endedAt: utcIso("09:30"),
    note: "До архива",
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
  await page.goto("/");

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
  const ankiItem = unsentItem(modal, anki.title, run.title);
  const runItem = unsentItem(modal, run.title, anki.title);
  await expect(ankiItem).toBeVisible();
  await expect(runItem).toBeVisible();
  await expect(ankiItem).toContainText("Запись Anki");
  const archivedReasonText = await ankiItem.innerText();

  await deleteTaskById(secondDevice, anki.id);
  await button(ankiItem, "Повторить").click();
  await expect
    .poll(() => ankiItem.innerText(), { timeout: SYNC_TIMEOUT_MS })
    .not.toBe(archivedReasonText);
  await expect(ankiItem).toContainText(anki.title);
  await expect(ankiItem).toContainText("09:00");
  await expect(ankiItem).toContainText("09:30");
  await expect(ankiItem).toContainText("Запись Anki");
  expect((await listTasks(page)).map((task) => task.id)).not.toContain(anki.id);

  await button(ankiItem, "Отменить изменение").click();
  const confirmClose = dialog(page, "Отменить изменение?");
  await expect(confirmClose).toBeVisible();
  await button(confirmClose, "Закрыть").click();
  await expect(confirmClose).toBeHidden();
  await expect(ankiItem).toBeVisible();

  await button(ankiItem, "Отменить изменение").click();
  const confirm = dialog(page, "Отменить изменение?");
  await expect(confirm).toBeVisible();
  await button(confirm, "Отмена").click();
  await expect(confirm).toBeHidden();
  await expect(ankiItem).toBeVisible();

  await page.reload();
  await expectQueueBanner(page, STATUS_FAILED);

  const reloadedModal = await openUnsentDialog(page);
  const reloadedAnki = unsentItem(reloadedModal, anki.title, run.title);
  const reloadedRun = unsentItem(reloadedModal, run.title, anki.title);
  await expect(reloadedAnki).toBeVisible();
  await expect(reloadedRun).toBeVisible();

  await button(reloadedAnki, "Отменить изменение").click();
  const confirmRemove = dialog(page, "Отменить изменение?");
  await expect(confirmRemove).toBeVisible();
  await button(confirmRemove, "Отменить изменение").click();
  await expect(confirmRemove).toBeHidden();

  await expect(reloadedAnki).toHaveCount(0);
  await expect(reloadedRun).toBeVisible();
  await button(reloadedModal, "Закрыть").click();
  await expect(reloadedModal).toBeHidden();
  await expectQueueBanner(page, STATUS_FAILED);

  const finalModal = await openUnsentDialog(page);
  await button(finalModal, "Отменить изменение").click();
  const confirmLast = dialog(page, "Отменить изменение?");
  await button(confirmLast, "Отменить изменение").click();
  await expect(confirmLast).toBeHidden();
  await expectNoQueueBanner(page);
});

test("14, 15. для отклонённого офлайн-таймера в «Неотправленных изменениях» видно «идёт»", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  await page.goto("/");

  await context.setOffline(true);
  await startFromPicker(page, anki.title);
  await archiveTask(secondDevice, anki.id);

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(modal).toContainText(anki.title);
  await expect(modal).toContainText("идёт");
});

test("14, 15. на ширине 390 px плашка и диалоги без горизонтальной прокрутки, при потере сети с отклонёнными видны плашка сохранения и «Посмотреть»", async ({
  page,
  context,
  secondDevice,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  await page.goto("/");

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: "На телефоне",
  });
  await addLocalSession(secondDevice, ZONE, anki.id, { start: "09:15", end: "09:45" });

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
  await expect(modal).toBeVisible();
  await expect(modal).toContainText("Пересекается с другой сессией этой задачи");
  await expect(button(modal, "Исправить")).toBeVisible();
  await expect(button(modal, "Повторить")).toBeVisible();
  await expect(button(modal, "Отменить изменение")).toBeVisible();
  await expectNoHorizontalScroll(page);

  await button(modal, "Отменить изменение").click();
  const confirm = dialog(page, "Отменить изменение?");
  await expect(confirm).toBeVisible();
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
  const modalText = await modal.innerText();
  expect(modalText).toContain("Anki");
  expect(modalText).not.toMatch(CYRILLIC);
});
