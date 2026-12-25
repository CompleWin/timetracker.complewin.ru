import { expect, test as base, type Locator, type Page } from "@playwright/test";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localInput,
  localIso,
  shortDateRu,
} from "./helpers/afternoon.ts";
import {
  activeTimers,
  addSession,
  archiveProject,
  archiveTask,
  createProject,
  createTask,
  getTask,
  listProjects,
  setTimeZone,
  startTimer,
} from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { expectNoHorizontalScroll, PHONE_VIEWPORT } from "./helpers/layout.ts";
import {
  addManualSessionOnHome,
  deferred,
  deleteTaskById,
  editSessionById,
  expectNoQueueBanner,
  expectPickerTasksLoaded,
  expectQueueBanner,
  getTaskSessionsWithDuration,
  getTaskWithTotal,
  openUnsentDialog,
  queueBanner,
  STATUS_FAILED,
  STATUS_OFFLINE_SAVED,
  STATUS_RETRY,
  STATUS_SENDING,
  stopTaskTimer,
  SYNC_TIMEOUT_MS,
  unsentDialog,
  waitRealMs,
} from "./helpers/offline-queue.ts";
import { openPicker, pickerTrigger, startFromPicker, stopTimerButton } from "./helpers/picker.ts";
import { boxOf, expectBox, expectPx, widthOf } from "./helpers/picker-size.ts";
import {
  isControlledByServiceWorker,
  reloadOnceServiceWorkerIsActive,
  SERVICE_WORKER_TEST_TIMEOUT_MS,
} from "./helpers/service-worker.ts";
import { openTaskPage } from "./helpers/task-page.ts";
import { sessionBlock } from "./helpers/timeline.ts";
import {
  button,
  chooseRadio,
  dialog,
  field,
  heading,
  island,
  runningNow,
  textOf,
} from "./helpers/ui.ts";
import { urlMatching } from "./helpers/url.ts";

const ZONE = afternoonZone();
const CYRILLIC = /[А-Яа-яЁё]/;
const ENGLISH_TRIGGER = "What are you doing? Pick a task and the timer starts right away";
const LOCAL_INTERVAL = "09:00–09:30";
const LOGGED_INTERVAL = "09:15–09:45";
const LOGGED_NOTE = "Повторение карточек";
const OVERLAP_REASON = "Пересечение 15 мин · 09:15–09:30";

const test = base.extend<{ secondDevice: Page }>({
  secondDevice: async ({ browser }, use) => {
    const context = await browser.newContext({ timezoneId: ZONE.timezoneId });
    await use(await context.newPage());
    await context.close();
  },
});

test("14. объединение с идущей сессией в журнале сохраняет ее запуск и заметки", async ({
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
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
    note: "План Anki",
  });
  const running = await startTimer(secondDevice, anki.id);
  await editSessionById(secondDevice, running.id, {
    startedAt: utcIso("09:15"),
    note: LOGGED_NOTE,
  });
  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(textOf(modal, "Пересечение с 09:15")).toBeVisible();
  await expect(textOf(modal, "09:00–идет")).toBeVisible();
  await expect(textOf(modal, "09:15–идет")).toBeVisible();
  await expect(textOf(modal, "На устройстве")).toBeVisible();
  await expect(textOf(modal, "В журнале")).toBeVisible();
  await button(modal, "Сохранить 09:00–идет").click();
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(secondDevice, anki.id)).toMatchObject([
    {
      id: running.id,
      startedAt: utcIso("09:00"),
      endedAt: null,
      note: LOGGED_NOTE + "\nПлан Anki",
    },
  ]);
});

test("15. при втором запуске повтор доступен только с сетью, новый отказ обновляет сравнение", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
  await context.setOffline(true);
  await startFromPicker(page, task.title);
  const running = await startTimer(secondDevice, task.id);
  await editSessionById(secondDevice, running.id, {
    startedAt: utcIso("09:15"),
    note: LOGGED_NOTE,
  });
  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(textOf(modal, "У этой задачи уже идет таймер")).toBeVisible();
  await expect(modal.getByRole("radio", { name: "Повторить отправку" })).toBeChecked();
  await context.setOffline(true);
  await expect(button(modal, "Повторить отправку")).toBeDisabled();
  await chooseRadio(modal, "Не сохранять эту сессию");
  await expect(button(modal, "Не сохранять")).toBeEnabled();
  await chooseRadio(modal, "Повторить отправку");
  await stopTaskTimer(secondDevice, task.id);
  await context.setOffline(false);
  await button(modal, "Повторить отправку").click();
  const updated = await openUnsentDialog(page);
  await expect(updated.getByRole("radio", { name: "Объединить в одну" })).toBeChecked();
  await expect(updated).toContainText(LOGGED_NOTE);
  await updated.getByRole("button", { name: /^Сохранить 09:15–идет$/ }).click();
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toMatchObject([
    { id: running.id, startedAt: utcIso("09:15"), endedAt: null, note: LOGGED_NOTE },
  ]);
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
  await expect(textOf(modal, OVERLAP_REASON)).toBeVisible();
  const local = await boxOf(textOf(modal, "На устройстве"));
  const logged = await boxOf(textOf(modal, "В журнале"));
  expect(local.y).toBeLessThan(logged.y);
  await expect(textOf(modal, "15 мин")).toBeVisible();
  await expect(modal.getByRole("radio")).toHaveCount(3);
  await expect(modal.getByRole("radio", { name: "Объединить в одну", exact: true })).toBeChecked();
  for (const label of ["Как на устройстве", "Как в журнале"]) {
    await expect(modal.getByRole("radio", { name: label, exact: true })).not.toBeChecked();
  }
  for (const value of [
    LOCAL_INTERVAL,
    LOGGED_INTERVAL,
    "09:00–09:45",
    localNote,
    LOGGED_NOTE,
    "Обе заметки сохранятся",
  ]) {
    await expect(textOf(modal, value)).toBeVisible();
  }
  await expect(button(modal, "Удалить")).toHaveCount(0);
  await expect(button(modal, "Сохранить 09:00–09:45")).toBeEnabled();
}

test("14. сравнение доступно без сети, ручная правка в том же диалоге дает две сессии общей длительностью 40 мин", async ({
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
  await expectPx(() => widthOf(modal), 540);
  await expect(textOf(modal, anki.title)).toBeVisible();
  await expect(textOf(modal, study.name)).toBeVisible();
  await expect(textOf(modal, todayDate)).toBeVisible();
  await expectOverlapComparison(modal, localNote);
  await expectNoHorizontalScroll(page);
  await expect(button(modal, "Задать вручную")).toBeVisible();
  await context.setOffline(true);
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/");
  const offlineBanner = queueBanner(reopened, STATUS_OFFLINE_SAVED);
  await expect(offlineBanner).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
  await button(offlineBanner, "Посмотреть").click();
  const reopenedModal = unsentDialog(reopened);
  await expectOverlapComparison(reopenedModal, localNote);

  await button(reopenedModal, "Задать вручную").click();
  await expect(reopened.getByRole("dialog")).toHaveCount(1);
  await expect(field(reopenedModal, "Начало")).toHaveValue("09:00");
  await expect(field(reopenedModal, "Конец")).toHaveValue("09:30");
  await expect(field(reopenedModal, "Заметка")).toHaveValue(localNote);
  await expect(button(reopenedModal, "Сохранить 09:00–09:30")).toBeDisabled();
  await button(reopenedModal, "Отмена").click();
  await expectOverlapComparison(reopenedModal, localNote);
  await context.setOffline(false);
  await expectQueueBanner(reopened, STATUS_FAILED);
  await button(reopenedModal, "Задать вручную").click();
  await field(reopenedModal, "Конец").fill("08:50");
  await expect(textOf(reopenedModal, "Конец должен быть позже начала")).toBeVisible();
  await field(reopenedModal, "Конец").fill("09:10");
  await field(reopenedModal, "Заметка").fill("Исправлено");
  await expect(textOf(reopenedModal, "Без пересечений")).toBeVisible();
  await expect(textOf(reopenedModal, "09:15")).toBeVisible();
  await button(reopenedModal, "Сохранить 09:00–09:10").click();
  await expect(reopenedModal).toBeHidden();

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

for (const archivedProject of [false, true]) {
  test(`15. одна кнопка возвращает задачу ${archivedProject ? "с архивным проектом" : "из архива"} и сохраняет сессию один раз`, async ({
    page,
    context,
    secondDevice,
  }) => {
    await loginBothDevices(page, secondDevice);
    const sport = await createProject(page, { name: "Спорт", color: "green" });
    const run = await createTask(page, { title: "Бег", projectId: sport.id });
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

    if (archivedProject) await archiveProject(secondDevice, sport.id);
    else await archiveTask(secondDevice, run.id);

    await context.setOffline(false);
    const modal = await openUnsentDialog(page);
    await expect(textOf(modal, run.title)).toBeVisible();
    await expect(textOf(modal, "08:00–08:40")).toBeVisible();
    await expect(textOf(modal, localNote)).toBeVisible();
    await expect(textOf(modal, "В архиве")).toBeVisible();
    await expect(textOf(modal, "Сессия 08:00–08:40 сохранится")).toBeVisible();
    await expect(textOf(modal, "Задача останется в архиве")).toBeVisible();
    await expect(modal.getByRole("radio")).toHaveCount(2);
    await expect(modal.getByRole("radio", { name: "Вернуть задачу из архива" })).toBeChecked();
    await expect(button(modal, "Задать вручную")).toHaveCount(0);
    await context.setOffline(true);
    await expect(button(modal, "Вернуть и сохранить")).toBeDisabled();
    await context.setOffline(false);
    await button(modal, "Вернуть и сохранить").click();
    await expectNoQueueBanner(page);
    expect(await getTask(page, run.id)).toMatchObject({ archived: false });
    expect(await listProjects(page)).toContainEqual(
      expect.objectContaining({ id: sport.id, archived: false }),
    );
    const sessions = await getTaskSessionsWithDuration(page, run.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      startedAt: utcIso("08:00"),
      endedAt: utcIso("08:40"),
      durationSec: 2_400,
      note: localNote,
    });
  });
}

test("15. переключение шагов, повторный отказ и отказ от сохранения без сети не затрагивают другие записи", async ({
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
  await expect(textOf(modal, "1 из 2")).toBeVisible();
  await expect(textOf(modal, "Запись Anki")).toBeVisible();
  await expect(textOf(modal, "Запись Бег")).toHaveCount(0);
  await expect(button(modal, "Предыдущее изменение")).toBeDisabled();
  await button(modal, "Следующее изменение").click();
  await expect(textOf(modal, "2 из 2")).toBeVisible();
  await expect(textOf(modal, "Запись Бег")).toBeVisible();
  await expect(button(modal, "Следующее изменение")).toBeDisabled();
  await chooseRadio(modal, "Не сохранять эту сессию");
  await button(modal, "Предыдущее изменение").click();
  await deleteTaskById(secondDevice, anki.id);
  await button(modal, "Вернуть и сохранить").click();
  await expect(textOf(modal, "Задача удалена")).toBeVisible();
  await expect(textOf(modal, "Запись Anki")).toBeVisible();
  await expect(modal.getByRole("radio")).toHaveCount(0);
  await expect(button(modal, "Вернуть и сохранить")).toHaveCount(0);
  expect((await page.request.get(`/api/tasks/${anki.id}`)).status()).toBe(404);
  await button(modal, "Закрыть").click();
  await page.reload();
  await expect(sessionBlock(page, run.title, "08:00–08:30")).toBeVisible();
  const reopened = await openUnsentDialog(page);
  await expect(textOf(reopened, "Запись Anki")).toBeVisible();
  await button(reopened, "Не сохранять").click();
  await expect(textOf(reopened, "Запись Anki")).toHaveCount(0);
  await expect(textOf(reopened, "Запись Бег")).toBeVisible();
  await expect(reopened.getByRole("radio", { name: "Вернуть задачу из архива" })).toBeChecked();
  await context.setOffline(true);
  await chooseRadio(reopened, "Не сохранять эту сессию");
  await button(reopened, "Не сохранять").click();
  await expect(reopened).toBeHidden();
  await context.setOffline(false);
  await expectNoQueueBanner(page);
  expect(await getTask(secondDevice, run.id)).toMatchObject({ archived: true });
  expect(await getTaskSessionsWithDuration(secondDevice, run.id)).toMatchObject([
    { id: loggedRun.id, note: "Бег утром" },
  ]);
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

test("14, 15. при ширине 390 px нижний лист и ручная правка доступны без горизонтальной прокрутки", async ({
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
  expect((await boxOf(viewOffline)).height).toBeGreaterThanOrEqual(44);
  await viewOffline.click();

  const modal = unsentDialog(page);
  await expectBox(modal, { x: 0, width: 390 });
  await expectOverlapComparison(modal, localNote);
  const note = await boxOf(textOf(modal, localNote));
  const modalBox = await boxOf(modal);
  expect(note.x + note.width).toBeLessThanOrEqual(modalBox.x + modalBox.width);
  expect(note.height).toBeGreaterThan((await boxOf(textOf(modal, "На устройстве"))).height);
  await expect(textOf(modal, shortDateRu(ZONE))).toBeVisible();
  const fixAction = await boxOf(button(modal, "Задать время вручную"));
  const save = await boxOf(button(modal, "Сохранить 09:00–09:45"));
  expect(fixAction.height).toBeGreaterThanOrEqual(44);
  expect(save.height).toBeGreaterThanOrEqual(48);
  expect(save.y).toBeLessThan(fixAction.y);
  expect(modalBox.y + modalBox.height).toBeCloseTo(PHONE_VIEWPORT.height, 0);
  await button(modal, "Задать время вручную").click();
  await field(modal, "Конец").fill("09:10");
  await expect(textOf(modal, "Ок")).toBeVisible();
  await expect(textOf(modal, "10 мин")).toBeVisible();
  await expect(textOf(modal, "09:15")).toBeVisible();
  await expect(button(modal, "Отмена")).toHaveCount(0);
  await expect(button(modal, "Сохранить 09:00–09:10")).toBeEnabled();
  await expectNoHorizontalScroll(page);
  await button(modal, "Назад").click();
  await expectOverlapComparison(modal, localNote);
});

test("14, 15. при locale en плашка и диалог неотправленных изменений без кириллицы, доступны архив, пересечение и ручная правка", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice, "en");
  const anki = await createTask(page, { title: "Anki" });
  const study = await createTask(page, { title: "Study" });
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

  await button(page, "Add manually").click();
  const manualDialog = dialog(page, "New session");
  await manualDialog.getByRole("button", { name: /^Task: / }).click();
  const taskPicker = manualDialog.getByRole("region", { name: "Task picker", exact: true });
  await field(taskPicker, "Search tasks").fill(study.title);
  await button(taskPicker, `Choose task: ${study.title}`).click();
  await field(manualDialog, "Start").fill(localInput(ZONE, "09:00"));
  await field(manualDialog, "End").fill(localInput(ZONE, "09:30"));
  await field(manualDialog, "Note").fill("Device plan");
  await button(manualDialog, "Save").click();
  await expect(manualDialog).toBeHidden();

  await archiveTask(secondDevice, anki.id);
  await addLocalSession(secondDevice, ZONE, study.id, {
    start: "09:15",
    end: "09:45",
    note: "Log notes",
  });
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

  await button(modal, "Next change").click();
  await expect(modal).toContainText("Study");
  await expect(textOf(modal, "Overlap 15 min · 09:15–09:30")).toBeVisible();
  await expect(textOf(modal, "On this device")).toBeVisible();
  await expect(textOf(modal, "In the log")).toBeVisible();
  await expect(modal.getByRole("radio", { name: "Merge sessions", exact: true })).toBeChecked();
  await expect(
    modal.getByRole("radio", { name: "Use device version", exact: true }),
  ).not.toBeChecked();
  await expect(
    modal.getByRole("radio", { name: "Use log version", exact: true }),
  ).not.toBeChecked();
  await expect(textOf(modal, "Both notes will be saved")).toBeVisible();
  await expect(modal).not.toContainText(CYRILLIC);
  await expectNoHorizontalScroll(page);

  await button(modal, "Edit manually").click();
  await field(modal, "End").fill("09:10");
  await expect(textOf(modal, "No overlap")).toBeVisible();
  await expect(button(modal, "Save 09:00–09:10")).toBeEnabled();
  await expect(modal).not.toContainText(CYRILLIC);
  await expectNoHorizontalScroll(page);
  await button(modal, "Back").click();

  await page.setViewportSize(PHONE_VIEWPORT);
  await expectBox(modal, { x: 0, width: 390 });
  await expect(modal).toContainText("Study");
  await expect(textOf(modal, "On this device")).toBeVisible();
  await expect(textOf(modal, "In the log")).toBeVisible();
  await expect(modal).not.toContainText(CYRILLIC);
  await expect(button(modal, "Close")).toBeVisible();
  await expectNoHorizontalScroll(page);

  await button(modal, "Set time manually").click();
  await field(modal, "End").fill("09:10");
  await expect(textOf(modal, "OK")).toBeVisible();
  await expect(modal).not.toContainText(CYRILLIC);
  await expectNoHorizontalScroll(page);
  await button(modal, "Save 09:00–09:10").click();

  await expect(modal).toContainText("Anki");
  await expect(modal).not.toContainText(CYRILLIC);
  await expect
    .poll(() => getTaskSessionsWithDuration(secondDevice, study.id), { timeout: SYNC_TIMEOUT_MS })
    .toHaveLength(2);
});

for (const [choice, action, expectedStart, expectedEnd, note] of [
  ["Объединить в одну", "Сохранить", "09:00", "09:45", LOGGED_NOTE + "\nПлан Anki"],
  ["Как на устройстве", "Оставить", "09:00", "09:30", "План Anki"],
  ["Как в журнале", "Оставить", "09:15", "09:45", LOGGED_NOTE],
] as const) {
  test(
    "14. выбор без сети переживает перезагрузку и сохраняет одну запись в журнале (" + choice + ")",
    async ({ page, context, secondDevice }) => {
      test.setTimeout(SERVICE_WORKER_TEST_TIMEOUT_MS);
      await loginBothDevices(page, secondDevice);
      const task = await createTask(page, { title: "Anki" });
      await page.goto("/");
      await reloadOnceServiceWorkerIsActive(page);
      await expectPickerTasksLoaded(page, task.title);
      await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();
      await context.setOffline(true);
      await addManualSessionOnHome(page, ZONE, {
        taskTitle: task.title,
        start: "09:00",
        end: "09:30",
        note: "План Anki",
      });
      const logged = await addLocalSession(secondDevice, ZONE, task.id, {
        start: "09:15",
        end: "09:45",
        note: LOGGED_NOTE,
      });
      await context.setOffline(false);
      await expect(sessionBlock(page, task.title, LOGGED_INTERVAL)).toBeVisible();
      const modal = await openUnsentDialog(page);
      await context.setOffline(true);
      await chooseRadio(modal, choice);
      const range = expectedStart + "–" + expectedEnd;
      await button(modal, action + " " + range).click();
      await expect(modal).toBeHidden();
      await page.reload();
      await expect(sessionBlock(page, task.title, range)).toBeVisible();
      await expect(button(page, "Посмотреть")).toHaveCount(0);
      expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toMatchObject([
        { id: logged.id, note: LOGGED_NOTE },
      ]);
      await context.setOffline(false);
      await expectNoQueueBanner(page);
      await expect
        .poll(() => getTaskSessionsWithDuration(secondDevice, task.id))
        .toMatchObject([
          {
            id: logged.id,
            startedAt: utcIso(expectedStart),
            endedAt: utcIso(expectedEnd),
            note,
          },
        ]);
    },
  );
}

test("14. правка существующей сессии заменяет конфликт через PATCH и сохраняет ID цели", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  const initial = await addLocalSession(page, ZONE, task.id, {
    start: "09:00",
    end: "09:10",
    note: "План Anki",
  });
  await page.goto("/");
  const block = sessionBlock(page, task.title, "09:00–09:10");
  await expect(block).toBeVisible();
  await expect(pickerTrigger(page)).toBeVisible();
  await expect(textOf(island(page, "Сводка за сегодня"), "1 сессия")).toBeVisible();
  await context.setOffline(true);
  await block.click();
  const form = dialog(page, "Сессия");
  await field(form, "Конец").fill(localInput(ZONE, "09:30"));
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  const conflict = await addLocalSession(secondDevice, ZONE, task.id, {
    start: "09:15",
    end: "09:45",
    note: LOGGED_NOTE,
  });
  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  const sent = page.waitForRequest(
    (r) => r.method() === "PATCH" && r.url().endsWith("/api/sessions/" + initial.id),
  );
  await button(modal, "Сохранить 09:00–09:45").click();
  expect((await sent).postDataJSON()).toMatchObject({ replaceSessionIds: [conflict.id] });
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toMatchObject([
    {
      id: initial.id,
      startedAt: utcIso("09:00"),
      endedAt: utcIso("09:45"),
      note: LOGGED_NOTE + "\nПлан Anki",
    },
  ]);
});

test("14. конфликт правки показывает актуальный конец с сервера и не откатывает нетронутые поля с другого устройства", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  const initial = await addLocalSession(page, ZONE, task.id, {
    start: "09:30",
    end: "10:00",
    note: "Старая",
  });
  await page.goto("/");
  const block = sessionBlock(page, task.title, "09:30–10:00");
  await expect(block).toBeVisible();
  await expect(pickerTrigger(page)).toBeVisible();

  await context.setOffline(true);
  await block.click();
  const form = dialog(page, "Сессия");
  await field(form, "Начало").fill(localInput(ZONE, "09:10"));
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();

  await editSessionById(secondDevice, initial.id, {
    endedAt: utcIso("10:15"),
    note: "Новая",
  });
  await addLocalSession(secondDevice, ZONE, task.id, {
    start: "09:00",
    end: "09:20",
    note: "",
  });

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(textOf(modal, "09:10–10:15")).toBeVisible();
  await expect(textOf(modal, "09:00–10:15")).toBeVisible();
  await chooseRadio(modal, "Как на устройстве");
  await button(modal, "Оставить 09:10–10:15").click();
  await expectNoQueueBanner(page);

  expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toMatchObject([
    {
      id: initial.id,
      startedAt: utcIso("09:10"),
      endedAt: utcIso("10:15"),
      note: "Новая",
    },
  ]);
});

test("14. при остановке таймера на другом устройстве конфликт правки показывает его актуальный конец и сохраняет завершенную сессию", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  const initial = await startTimer(page, task.id);
  await editSessionById(page, initial.id, { startedAt: utcIso("10:00") });
  await page.goto("/");
  const block = sessionBlock(page, task.title, "10:00–идёт");
  await expect(block).toBeVisible();
  await expect(pickerTrigger(page)).toBeVisible();

  await context.setOffline(true);
  await block.click();
  const form = dialog(page, "Сессия");
  await field(form, "Начало").fill(localInput(ZONE, "09:20"));
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();

  await editSessionById(secondDevice, initial.id, { endedAt: utcIso("10:15") });
  await addLocalSession(secondDevice, ZONE, task.id, {
    start: "09:00",
    end: "09:30",
    note: "",
  });

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await expect(textOf(modal, "09:20–10:15")).toBeVisible();
  await expect(textOf(modal, "09:00–10:15")).toBeVisible();
  await button(modal, "Сохранить 09:00–10:15").click();
  await expectNoQueueBanner(page);

  expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toMatchObject([
    {
      id: initial.id,
      startedAt: utcIso("09:00"),
      endedAt: utcIso("10:15"),
    },
  ]);
});

test("14. повторная правка времени без сети после выбора объединения сбрасывает замену и сохраняет обе сессии", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  const initial = await addLocalSession(page, ZONE, task.id, {
    start: "08:00",
    end: "08:30",
  });
  await page.goto("/");
  const block = sessionBlock(page, task.title, "08:00–08:30");
  await expect(block).toBeVisible();
  await expect(pickerTrigger(page)).toBeVisible();

  await context.setOffline(true);
  await block.click();
  const form = dialog(page, "Сессия");
  await field(form, "Конец").fill(localInput(ZONE, "09:30"));
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();

  const conflict = await addLocalSession(secondDevice, ZONE, task.id, {
    start: "09:15",
    end: "09:45",
  });
  await context.setOffline(false);
  await expect(sessionBlock(page, task.title, LOGGED_INTERVAL)).toBeVisible();
  const modal = await openUnsentDialog(page);

  await context.setOffline(true);
  await button(modal, "Сохранить 08:00–09:45").click();
  await expect(modal).toBeHidden();

  await sessionBlock(page, task.title, "08:00–09:45").click();
  const editAgain = dialog(page, "Сессия");
  await field(editAgain, "Конец").fill(localInput(ZONE, "09:00"));
  await button(editAgain, "Сохранить").click();
  await expect(editAgain).toBeHidden();

  await context.setOffline(false);
  await expectNoQueueBanner(page);
  expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: initial.id,
        startedAt: utcIso("08:00"),
        endedAt: utcIso("09:00"),
      }),
      expect.objectContaining({
        id: conflict.id,
        startedAt: utcIso("09:15"),
        endedAt: utcIso("09:45"),
      }),
    ]),
  );
});

test("14. ручная правка не блокируется устаревшей копией конфликтующей сессии в снимке", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  const conflict = await addLocalSession(page, ZONE, task.id, {
    start: "09:00",
    end: "09:25",
  });
  await page.goto("/");
  await expect(sessionBlock(page, task.title, "09:00–09:25")).toBeVisible();
  await expect(pickerTrigger(page)).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: task.title,
    start: "09:30",
    end: "10:00",
  });

  await editSessionById(secondDevice, conflict.id, {
    startedAt: utcIso("09:15"),
    endedAt: utcIso("09:45"),
  });

  const holdReads = deferred();
  await context.route(urlMatching("/api/sessions"), async (route) => {
    if (route.request().method() === "GET") await holdReads.promise;
    await route.continue();
  });

  try {
    await context.setOffline(false);
    const modal = await openUnsentDialog(page);
    await context.setOffline(true);
    await button(modal, "Задать вручную").click();
    await field(modal, "Начало").fill("09:00");
    await field(modal, "Конец").fill("09:10");
    await expect(textOf(modal, "Без пересечений")).toBeVisible();
    await expect(button(modal, "Сохранить 09:00–09:10")).toBeEnabled();
    await button(modal, "Сохранить 09:00–09:10").click();
    await expect(modal).toBeHidden();

    await context.setOffline(false);
    holdReads.resolve();
    await expectNoQueueBanner(page);
    expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toHaveLength(2);
  } finally {
    holdReads.resolve();
    await context.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("14. при конфликте с сессией через полночь в ручной правке доступны поля с датой", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: task.title,
    start: "00:05",
    end: "00:25",
  });

  await addSession(secondDevice, task.id, {
    startedAt: localIso(ZONE, "23:40", 1),
    endedAt: localIso(ZONE, "00:15", 0),
  });

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await button(modal, "Задать вручную").click();
  await expect(field(modal, "Начало")).toHaveAttribute("type", "datetime-local");
  await expect(field(modal, "Конец")).toHaveAttribute("type", "datetime-local");
  await field(modal, "Начало").fill(localInput(ZONE, "00:15"));
  await field(modal, "Конец").fill(localInput(ZONE, "00:35"));
  await expect(textOf(modal, "Без пересечений")).toBeVisible();
  await button(modal, "Сохранить 00:15–00:35").click();
  await expectNoQueueBanner(page);
});

test("14. ручная правка отклонённого edit без overlap показывает актуальный серверный конец и отправляет свежую метку времени", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  const initial = await addLocalSession(page, ZONE, task.id, {
    start: "09:00",
    end: "09:30",
    note: "Старая",
  });
  await page.goto("/");
  const block = sessionBlock(page, task.title, "09:00–09:30");
  await expect(block).toBeVisible();
  await expect(pickerTrigger(page)).toBeVisible();

  await context.setOffline(true);
  await block.click();
  const form = dialog(page, "Сессия");
  await field(form, "Начало").fill(localInput(ZONE, "09:20"));
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();

  await editSessionById(secondDevice, initial.id, {
    endedAt: utcIso("09:15"),
    note: "Сервер",
  });

  await context.setOffline(false);
  await expect(sessionBlock(page, task.title, "09:00–09:15")).toBeVisible();
  const modal = await openUnsentDialog(page);
  await expect(textOf(modal, "09:20–09:15")).toBeVisible();
  await expect(textOf(modal, "09:20–09:30")).toHaveCount(0);

  await button(modal, "Задать вручную").click();
  await expect(field(modal, "Начало")).toHaveValue("09:20");
  await expect(field(modal, "Конец")).toHaveValue("09:15");
  await expect(textOf(modal, "Конец должен быть позже начала")).toBeVisible();

  await field(modal, "Начало").fill("09:18");
  await expect(textOf(modal, "Конец должен быть позже начала")).toBeVisible();
  await expect(button(modal, "Сохранить 09:18–09:15")).toBeDisabled();

  await field(modal, "Начало").fill("09:10");
  await expect(button(modal, "Сохранить 09:10–09:15")).toBeEnabled();

  await editSessionById(secondDevice, initial.id, { startedAt: utcIso("09:05") });
  await waitRealMs(100);
  await field(modal, "Начало").fill("09:20");
  await field(modal, "Конец").fill("09:30");
  await button(modal, "Сохранить 09:20–09:30").click();
  await expectNoQueueBanner(page);

  expect(await getTaskSessionsWithDuration(secondDevice, task.id)).toMatchObject([
    {
      id: initial.id,
      startedAt: utcIso("09:20"),
      endedAt: utcIso("09:30"),
      note: "Сервер",
    },
  ]);
});

test("14. в ручной правке пересечения ввод Конец <= Начало скрывает старую пилюлю пересечения", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: task.title,
    start: "09:00",
    end: "09:30",
  });
  await addLocalSession(secondDevice, ZONE, task.id, {
    start: "09:15",
    end: "09:45",
  });

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);
  await button(modal, "Задать вручную").click();
  await expect(textOf(modal, OVERLAP_REASON)).toBeVisible();

  await field(modal, "Конец").fill("08:50");
  await expect(textOf(modal, "Конец должен быть позже начала")).toBeVisible();
  await expect(textOf(modal, OVERLAP_REASON)).toHaveCount(0);
  await expect(textOf(modal, "Без пересечений")).toHaveCount(0);
});

test("14. при наличии отклонённой записи кнопка «Посмотреть» остаётся в плашке во время отправки другой записи", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const anki = await createTask(page, { title: "Anki" });
  const run = await createTask(page, { title: "Бег" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, anki.title, run.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: anki.title,
    start: "09:00",
    end: "09:30",
  });
  await addLocalSession(secondDevice, ZONE, anki.id, {
    start: "09:15",
    end: "09:45",
  });

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: run.title,
    start: "10:00",
    end: "10:20",
  });

  const releaseSend = deferred();
  await context.route(urlMatching(`/api/tasks/${run.id}/sessions`), async (route) => {
    if (route.request().method() === "POST") await releaseSend.promise;
    await route.continue();
  });

  try {
    await context.setOffline(false);
    const sendingBanner = queueBanner(page, STATUS_SENDING);
    await expect(sendingBanner).toBeVisible({ timeout: SYNC_TIMEOUT_MS });
    await expect(button(sendingBanner, "Посмотреть")).toBeVisible();
  } finally {
    releaseSend.resolve();
    await context.unrouteAll({ behavior: "ignoreErrors" });
  }

  await expectQueueBanner(page, STATUS_FAILED);
  await expect
    .poll(() => getTaskSessionsWithDuration(secondDevice, run.id), { timeout: SYNC_TIMEOUT_MS })
    .toHaveLength(1);
});

test("14. остановка возобновлённого из конфликта таймера во время паузы 429 завершает его на сервере", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await startFromPicker(page, task.title);
  await expect(stopTimerButton(runningNow(page), task.title)).toBeVisible();

  await waitRealMs(1_100);
  await startTimer(secondDevice, task.id);
  await waitRealMs(1_100);
  const logged = await stopTaskTimer(secondDevice, task.id);

  await context.setOffline(false);
  const modal = await openUnsentDialog(page);

  let patchAttempts = 0;
  await context.route(urlMatching(`/api/sessions/${logged.id}`), async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }
    patchAttempts += 1;
    if (patchAttempts === 1) {
      await route.fulfill({
        status: 429,
        headers: { "retry-after": "4", "x-server-now": new Date().toISOString() },
        json: { error: { code: "rate_limited", message: "Retry later" } },
      });
      return;
    }
    await route.continue();
  });

  try {
    await modal.getByRole("button", { name: /^Сохранить / }).click();
    await expect(modal).toBeHidden();
    await expectQueueBanner(page, STATUS_RETRY);
    const stop = stopTimerButton(runningNow(page), task.title);
    await expect(stop).toBeVisible();

    await stop.click();
    await expect(runningNow(page)).toHaveCount(0);
    await expectNoQueueBanner(page);
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
  }

  expect(patchAttempts).toBe(2);
  expect(await activeTimers(secondDevice)).toEqual([]);
  const sessions = await getTaskSessionsWithDuration(secondDevice, task.id);
  expect(sessions).toHaveLength(1);
  expect(sessions[0]?.id).toBe(logged.id);
  expect(sessions[0]?.endedAt).not.toBeNull();
});

test("14. остановка локального старта до повтора после 429 сохраняет завершённую сессию вместо ложного пересечения", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await startFromPicker(page, task.title);
  await expect(stopTimerButton(runningNow(page), task.title)).toBeVisible();
  await page.getByRole("button", { name: new RegExp(`^Изменить сессию ${task.title}, `) }).click();
  const editStart = dialog(page, "Сессия");
  await field(editStart, "Начало").fill(localInput(ZONE, "09:00"));
  await button(editStart, "Сохранить").click();
  await expect(editStart).toBeHidden();

  let startAttempts = 0;
  const completed: number[] = [];
  let deadline = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === `/api/tasks/${task.id}/sessions`
    )
      completed.push(Date.now());
  });
  await context.route(urlMatching(`/api/tasks/${task.id}/start`), async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    startAttempts += 1;
    if (startAttempts === 1) {
      deadline = Date.now() + 4000;
      await route.fulfill({
        status: 429,
        headers: { "retry-after": "4", "x-server-now": new Date().toISOString() },
        json: { error: { code: "rate_limited", message: "Retry later" } },
      });
      return;
    }
    await route.continue();
  });

  try {
    await context.setOffline(false);
    await expectQueueBanner(page, STATUS_RETRY);

    await sessionBlock(page, task.title, "09:00–идёт").click();
    const finishForm = dialog(page, "Сессия");
    await field(finishForm, "Конец").fill(localInput(ZONE, "09:10"));
    await button(finishForm, "Сохранить").click();
    await expect(finishForm).toBeHidden();

    const later = await addLocalSession(secondDevice, ZONE, task.id, {
      start: "09:20",
      end: "09:40",
      note: "Поздняя в журнале",
    });

    await expectNoQueueBanner(page);
    expect(startAttempts).toBe(1);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toBeGreaterThanOrEqual(deadline);
    const sessions = await getTaskSessionsWithDuration(secondDevice, task.id);
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ startedAt: utcIso("09:00"), durationSec: 600 }),
        expect.objectContaining({
          id: later.id,
          startedAt: utcIso("09:20"),
          durationSec: 1_200,
          note: "Поздняя в журнале",
        }),
      ]),
    );
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("14. правка времени локальной сессии в открытом диалоге «Сессия» после отклонения 409 отправляет исправленный интервал", async ({
  page,
  context,
  secondDevice,
}) => {
  await loginBothDevices(page, secondDevice);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: task.title,
    start: "09:00",
    end: "09:30",
    note: "Локальная",
  });

  await sessionBlock(page, task.title, LOCAL_INTERVAL).click();
  const form = dialog(page, "Сессия");
  await expect(form).toBeVisible();

  const logged = await addLocalSession(secondDevice, ZONE, task.id, {
    start: "09:15",
    end: "09:45",
    note: LOGGED_NOTE,
  });

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_FAILED);

  await field(form, "Конец").fill(localInput(ZONE, "09:10"));
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  await expectNoQueueBanner(page);

  const sessions = await getTaskSessionsWithDuration(secondDevice, task.id);
  expect(sessions).toHaveLength(2);
  expect(sessions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        startedAt: utcIso("09:00"),
        durationSec: 600,
        note: "Локальная",
      }),
      expect.objectContaining({
        id: logged.id,
        startedAt: utcIso("09:15"),
        durationSec: 1_800,
        note: LOGGED_NOTE,
      }),
    ]),
  );
});
