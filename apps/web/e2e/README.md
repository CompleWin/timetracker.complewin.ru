# Хелперы e2e

Карта для того, кто пишет e2e-тесты. Здесь сказано, какой хелпер за что отвечает, чтобы не читать все хелперы подряд. Открывай файл из таблицы, только когда тест его использует.

Раздел "Пример" и столбец "Функции" в таблице "Файлы" пишет `npm run format`, руками их не правят. Если ты добавил файл в `helpers/`, запусти `npm run format` и заполни у новой строки столбец "Описание". `npm run lint` падает, если пример или таблица отстали от кода, у файла нет описания или образца из списка "Образцы" нет.

## Как идёт тест

- Тесты лежат в `apps/web/e2e/*.spec.ts` и идут в Playwright в Chromium с локалью `ru-RU`.
- `playwright.config.ts` собирает фронтенд и поднимает Worker на порту 8788. Локально уже запущенный сервер переиспользуется вместе со своей сборкой.
- Если сценарию нужен вход, используй loginAs(page), чтобы у теста был свой пользователь. Гостевые сценарии начинай без сессии.
- Элементы ищут по роли и видимому тексту. Правила e2e-контракта описаны в `docs/contract.md`.
- Один файл запускается командой `npx playwright test e2e/<файл>.spec.ts` из `apps/web`. Полный прогон на слабой машине иногда падает из-за нагрузки, упавшие файлы перезапускай отдельно.

## Пример

Так выглядит e2e-тест со временем: пояс, где сейчас день, вход, данные через API, действия и проверки по роли. `npm run format` копирует сюда настоящий тест, а typecheck и тестовый прогон в CI проверяют его типы и поведение.

<!-- test-map:example:start -->

`session-dialog.spec.ts`:

```ts
import { expect, test } from "@playwright/test";
import { activeTimers, addSession, createTask, getSession, startTimer } from "./helpers/api.ts";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localIso,
  localTime,
  loginInZone,
  weekdayDateRu,
} from "./helpers/afternoon.ts";
import { PHONE_VIEWPORT } from "./helpers/layout.ts";
import { editSessionById } from "./helpers/offline-queue.ts";
import { expectPeriod, periodField, periodTime, setPeriod } from "./helpers/period.ts";
import { button, dialog, field, group, link, textOf } from "./helpers/ui.ts";

const ZONE = afternoonZone();
const RUNNING_END_HINT = "Пусто, пока сессия идёт. Укажи время, чтобы остановить её в этот момент.";

test.use({ timezoneId: ZONE.timezoneId });

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

for (const fromTask of [false, true]) {
  const opener = fromTask ? "Добавить сессию" : "Добавить вручную";
  test(`2. «${opener}» открывает пустой период, в календаре выбран сегодняшний день`, async ({
    page,
  }) => {
    const task = await createTask(page, { title: "Anki" });
    await page.goto(fromTask ? `/tasks/${task.id}` : "/");
    await button(page, opener).click();
    const form = dialog(page, "Новая сессия");
    const period = periodField(form);
    await expect(textOf(period, "ЧЧ:ММ")).toHaveCount(2);
    await expect(button(form, "Сохранить")).toBeDisabled();
    await period.press("Enter");
    await expect(button(form, weekdayDateRu(ZONE))).toHaveAttribute("aria-pressed", "true");
    for (const name of ["Начало", "Конец"] as const) {
      await expect(periodTime(form, name)).toHaveValue("");
      await expect(periodTime(form, name)).toHaveAttribute("placeholder", "ЧЧ:ММ");
    }
    await button(form, "Сейчас").click();
    await expect(periodTime(form, "Начало")).toHaveValue(/^\d{2}:\d{2}$/);
    await expect(periodTime(form, "Конец")).toHaveValue("");
  });
}

test("4. на телефоне нажатие на карточку не открывает календарь и не фокусирует ввод", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "09:00", end: "09:30" });
  await page.goto("/");
  await page.getByRole("button", { name: /^Изменить сессию Anki,/ }).click();
  const form = dialog(page, "Сессия");
  await expectPeriod(form, "09:00", "09:30");
  await expect(button(form, "Предыдущий месяц")).toBeHidden();
  await expect(button(form, "Готово")).toBeHidden();
  await expect(form.locator("input:focus, textarea:focus, [contenteditable]:focus")).toHaveCount(0);
});

test("7. закрытие панели отменяет обе правки, а закрытие формы после «Готово» не меняет запись", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Anki" });
  const session = await addLocalSession(page, ZONE, task.id, {
    start: "09:00",
    end: "09:45",
    note: "До правки",
  });
  await page.goto("/");
  await page.getByRole("button", { name: /^Изменить сессию Anki,/ }).click();
  const form = dialog(page, "Сессия");
  const period = periodField(form);
  await field(form, "Заметка").fill("Новая заметка");
  for (const action of ["Закрыть", "Escape", "Вне панели"]) {
    await period.press("Enter");
    await periodTime(form, "Начало").fill("08:15");
    await periodTime(form, "Конец").fill("10:45");
    if (action === "Escape") await page.keyboard.press("Escape");
    else if (action === "Закрыть") await button(form, "Закрыть").click();
    else await page.mouse.click(5, 5);
    await expect(period).toBeFocused();
    await expectPeriod(form, "09:00", "09:45");
    await expect(textOf(form, task.title)).toBeVisible();
    await expect(field(form, "Заметка")).toHaveValue("Новая заметка");
  }
  await setPeriod(form, { start: "08:15", end: "10:45" });
  await expect(period).toBeFocused();
  await expectPeriod(form, "08:15", "10:45");
  expect(await getSession(page, session.id)).toMatchObject(session);
  await button(form, "Закрыть").click();
  await expect(form).toBeHidden();
  expect(await getSession(page, session.id)).toMatchObject(session);
});

test("8. очистка конца убирает дату и время остановки, после сохранения таймер продолжает идти", async ({
  page,
}) => {
  const anki = await createTask(page, { title: "Anki" });
  const running = await startTimer(page, anki.id);
  const startedAt = new Date(localIso(ZONE, "09:00")).toISOString();
  await editSessionById(page, running.id, { startedAt });
  await page.goto("/");
  await page.getByRole("button", { name: /^Изменить сессию Anki,/ }).click();
  const form = dialog(page, "Сессия");
  await expect(textOf(form, RUNNING_END_HINT)).toBeVisible();
  await expect(field(form, "Заметка")).toHaveAttribute("placeholder", "Что сделано");
  await periodField(form).press("Enter");
  const end = periodTime(form, "Конец");
  const stopDate = localDateRu(ZONE, startedAt);
  await expect(end).toHaveValue("");
  await end.fill("10:30");
  await expect(group(form, "Конец")).toContainText(stopDate);
  await button(form, "Очистить").click();
  await expect(end).toHaveValue("");
  await expect(group(form, "Конец")).not.toContainText(stopDate);
  await button(form, "Готово").click();
  await field(form, "Заметка").fill("Ещё работаю");
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  await expect
    .poll(() => activeTimers(page))
    .toMatchObject([{ id: running.id, startedAt, endedAt: null, note: "Ещё работаю" }]);
});

test("10. неполный, обратный и будущий периоды нельзя подтвердить, исправление сохраняет начало", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Anki" });
  await page.goto(`/tasks/${task.id}`);
  await button(page, "Добавить сессию").click();
  const form = dialog(page, "Новая сессия");
  await periodField(form).press("Enter");
  const done = button(form, "Готово");
  const start = periodTime(form, "Начало");
  const end = periodTime(form, "Конец");
  await start.fill("09:00");
  await expect(done).toBeDisabled();
  for (const time of ["09:00", "08:59"]) {
    await end.fill(time);
    await expect(done).toBeDisabled();
    await expect(textOf(form, "Конец должен быть позже начала")).toBeVisible();
  }
  await end.fill("23:55");
  await expect(done).toBeDisabled();
  await expect(textOf(form, "Нельзя указать время в будущем")).toBeVisible();
  await end.fill("10:00");
  await expect(start).toHaveValue("09:00");
  await expect(textOf(form, "Нельзя указать время в будущем")).toBeHidden();
  await expect(done).toBeEnabled();
});

test("10. при изменении конца время начала сохраняется с секундами и миллисекундами", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Anki" });
  const startedAt = new Date(Date.parse(localIso(ZONE, "10:00")) + 37_528).toISOString();
  const session = await addSession(page, task.id, { startedAt, endedAt: localIso(ZONE, "11:00") });
  await page.goto("/");
  await page.getByRole("button", { name: /^Изменить сессию Anki,/ }).click();
  const form = dialog(page, "Сессия");
  await setPeriod(form, { end: "11:15" });
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  await expect
    .poll(() => getSession(page, session.id))
    .toMatchObject({ startedAt, endedAt: new Date(localIso(ZONE, "11:15")).toISOString() });
});

test("42. в «Сессия», открытом на странице этой задачи, ссылки «К задаче» нет", async ({
  page,
}) => {
  const anki = await createTask(page, { title: "Anki" });
  const running = await startTimer(page, anki.id);
  await page.goto(`/tasks/${anki.id}`);

  await page.getByRole("button", { name: /^Изменить сессию / }).click();

  const form = dialog(page, "Сессия");
  await expect(textOf(periodField(form), localTime(ZONE, running.startedAt))).toBeVisible();
  await expect(link(form, "К задаче")).toHaveCount(0);
});
```

<!-- test-map:example:end -->

## Правила

- Данные для теста создают через API из страницы хелперами `api.ts`, а не через интерфейс. Интерфейс трогают только там, где его проверяет критерий.
- e2e идут по настоящим часам, `X-Test-Now` здесь нет. Если тест зависит от даты или времени суток, он выбирает пояс через `afternoonZone`, как в примере, и переводит время хелперами `afternoon.ts`. Для другого часа есть `zoneAtHour` из `timeline.ts`, для московского времени `moscow-time.ts`.

## Файлы

<!-- test-map:files:start -->

| Файл                | Описание                                                    | Функции                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account-menu.ts`   | меню аккаунта                                               | `menuButton`, `openAccountMenu`, `accountMenu`, `goToSection`                                                                                                                                                                                                                                                                                                                                                                                 |
| `afternoon.ts`      | пояс с 13:00 и перевод времени, см. раздел "Правила"        | `afternoonZone`, `loginInZone`, `addLocalSession`, `localIso`, `localInput`, `localTime`, `localDateRu`, `localDateTimeRu`, `shortDateRu`, `weekdayDateRu`, `dayMonthRu`, `weekdayShortRu`                                                                                                                                                                                                                                                    |
| `api.ts`            | данные через API из страницы, см. раздел "Правила"          | `createProject`, `createTask`, `getTask`, `listTasks`, `archiveTask`, `pinTask`, `archiveProject`, `startTimer`, `getSession`, `activeTimers`, `taskSessions`, `addSession`, `setTimeZone`, `currentUser`, `botUsername`, `publisherContacts`, `listProjects`                                                                                                                                                                                 |
| `auth.ts`           | вход через `POST /auth/dev-login`                           | `uniqueTelegramId`, `loginAs`                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `clock.ts`          | часы таймера на экране                                      | `clockIn`, `readClockSec`, `expectClockTicks`                                                                                                                                                                                                                                                                                                                                                                                                 |
| `console.ts`        | ошибки консоли                                              | `collectConsoleErrors`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `landing.ts`        | лендинг, `REPO_URL`                                         | `languageButton`, `languageList`, `languageOption`, `chooseLanguage`, `heroBadge`, `demo`, `scrollDemoIntoView`, `timersBlock`, `shownTexts`, `isOnScreen`, `startDemoPlayback`                                                                                                                                                                                                                                                               |
| `layout.ts`         | ширина телефона `PHONE_VIEWPORT` и горизонтальная прокрутка | `expectNoHorizontalScroll`                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `moscow-time.ts`    | время в `Europe/Moscow`                                     | `moscowIso`, `moscowDate`, `moscowTime`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `offline-queue.ts`  | офлайн-очередь, плашки статуса и диалог неотправленных      | `queueBanner`, `expectQueueBanner`, `expectNoQueueBanner`, `expectPickerTasksLoaded`, `stopTaskTimer`, `editSessionById`, `deleteTaskById`, `getTaskWithTotal`, `getTaskSessionsWithDuration`, `waitRealMs`, `deferred`, `selectTaskInSessionDialog`, `addManualSessionOnHome`, `unsentDialog`, `openUnsentDialog`                                                                                                                            |
| `period.ts`         | выбор и проверка периода сессии                             | `periodField`, `periodTime`, `expectPeriod`, `setPeriod`                                                                                                                                                                                                                                                                                                                                                                                      |
| `picker-size.ts`    | размер панели выбора                                        | `pickerRegion`, `resizeHandle`, `boxOf`, `isInside`, `bottomEdge`, `widthOf`, `panelWidth`, `panelHeight`, `panelSize`, `expectPx`, `expectBox`, `listHeight`, `expectPanelSize`, `scrollHandleIntoView`, `handleCenter`, `dragHandleTo`, `dragHandleBy`, `rawPickerSize`, `storedPickerSize`, `expectStoredSize`, `storePickerSize`                                                                                                          |
| `picker.ts`         | панель выбора задачи                                        | `pickerTrigger`, `taskSearch`, `projectTree`, `foundTasks`, `startTimerButton`, `stopTimerButton`, `alreadyRunningButton`, `openPicker`, `expectPickerClosed`, `searchTasks`, `startFromPicker`, `openCreateDialog`, `submitNewTask`, `createTaskInDialog`, `expectStartRows`, `expectTopToBottom`                                                                                                                                            |
| `service-worker.ts` | service worker                                              | `reloadOnceServiceWorkerIsActive`, `isControlledByServiceWorker`                                                                                                                                                                                                                                                                                                                                                                              |
| `task-page.ts`      | страница задачи                                             | `openTaskPage`, `taskHeader`, `byDayIsland`, `openTaskEditor`, `saveTaskEditor`, `moveTaskToProject`                                                                                                                                                                                                                                                                                                                                          |
| `tasks-page.ts`     | страница "Задачи"                                           | `openTasksPage`, `groupHeading`, `taskSearchField`, `selectAllCheckbox`, `taskCheckbox`, `editTaskButton`, `archiveTaskButton`, `selectedTasks`, `moveTargetField`, `taskRow`, `selectTasks`, `searchOnTasksPage`, `moveSelectedTo`, `openArchiveConfirm`, `sportStudyLanguages`                                                                                                                                                              |
| `timeline.ts`       | хронология                                                  | `zoneAtHour`, `waitPastFullHour`, `timeline`, `timeScale`, `sessionBlock`, `fillGapButton`, `nowLine`, `hourMarks`, `hourMarkTexts`, `firstHourMark`, `lastHourMark`, `spanOf`, `middleOf`, `expectShownInScale`, `expectNowLineShownInScale`, `expectFirstMarkShownInScale`, `expectLastMarkShownInScale`, `scaleScrollTop`, `waitForOpeningScroll`, `scrollScaleToStart`, `nextApiRead`, `returnToTab`, `afterNextFrames`, `dashedFrameTop` |
| `ui.ts`             | локаторы по роли с точным именем                            | `button`, `heading`, `pageTitle`, `link`, `group`, `field`, `island`, `region`, `runningNow`, `pageFooter`, `dialog`, `menuItem`, `textOf`, `expectInSection`, `chooseRadio`, `focusWithKeyboard`                                                                                                                                                                                                                                             |
| `url.ts`            | проверка адреса для `toHaveURL`                             | `urlMatching`                                                                                                                                                                                                                                                                                                                                                                                                                                 |

<!-- test-map:files:end -->

## Образцы

Кроме теста из раздела "Пример":

- `task-page-actions.spec.ts`: обычный тест без зависимости от времени, с данными через API, кликами и проверкой по роли.
