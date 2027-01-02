import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectPeriod, periodField, periodTime, setPeriod } from "./helpers/period.ts";
import {
  activeTimers,
  addSession,
  createProject,
  createTask,
  pinTask,
  startTimer,
  taskSessions,
  type Session,
} from "./helpers/api.ts";
import {
  addLocalSession,
  afternoonZone,
  localDateRu,
  localIso,
  localTime,
  loginInZone,
  weekdayDateRu,
} from "./helpers/afternoon.ts";
import { expectNoHorizontalScroll, PHONE_VIEWPORT } from "./helpers/layout.ts";
import { boxOf, expectBox, expectPx, listHeight, pickerRegion } from "./helpers/picker-size.ts";
import {
  button,
  dialog,
  expectInSection,
  field,
  group,
  heading,
  link,
  textOf,
} from "./helpers/ui.ts";
import { nextApiRead, returnToTab } from "./helpers/timeline.ts";
import { urlMatching } from "./helpers/url.ts";

const ZONE = afternoonZone();
const SESSION_BLOCK = /^Изменить сессию /;
const FILL_GAP = /^Заполнить пропуск /;

test.use({ timezoneId: ZONE.timezoneId });

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

function sessionBlock(page: Page, title: string, range: string): Locator {
  return button(page, `Изменить сессию ${title}, ${range}`);
}

function fillGapButton(page: Page, range: string): Locator {
  return button(page, `Заполнить пропуск ${range}`);
}

function showGapsCheckbox(page: Page): Locator {
  return page.getByRole("checkbox", { name: "Показывать пропуски", exact: true });
}

async function setShowGaps(page: Page, show: boolean): Promise<void> {
  const saved = page.waitForResponse((response) => {
    const request = response.request();
    return (
      request.method() === "PATCH" &&
      new URL(response.url()).pathname === "/api/me" &&
      request.postDataJSON()?.showGaps === show
    );
  });
  await showGapsCheckbox(page).setChecked(show);
  expect((await saved).status()).toBe(200);
}

function runningRange(running: Session): string {
  return `${localTime(ZONE, running.startedAt)}–идёт`;
}

async function openNewSessionWith(page: Page, opener: string): Promise<Locator> {
  await button(page, opener).click();
  const form = dialog(page, "Новая сессия");
  await expect(form).toBeVisible();
  return form;
}

async function openSessionTaskPicker(form: Locator): Promise<Locator> {
  const taskField = form.getByRole("button", { name: /^Задача: / });
  await expect(taskField).toHaveAttribute("aria-expanded", "false");
  const { y } = await boxOf(taskField);
  await taskField.click();
  await expect(taskField).toBeHidden();
  const picker = pickerRegion(form.page());
  const viewport = form.page().viewportSize();
  if (viewport && viewport.width < 768) await expectBox(picker, { x: 0, y: 0, ...viewport });
  else await expectBox(picker, { y });
  const search = field(picker, "Поиск задач");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  return picker;
}

test("35. в «Хронологии» сегодняшняя дата, блоки двух остановленных и идущей сессии, между остановленными «Пропуск 45 мин» и «Заполнить пропуск», вчерашней сессии нет", async ({
  page,
}) => {
  const anki = await createTask(page, { title: "Anki" });
  const run = await createTask(page, { title: "Бег" });
  await addLocalSession(page, ZONE, anki.id, { start: "16:00", end: "16:30", daysAgo: 1 });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await addLocalSession(page, ZONE, anki.id, { start: "11:15", end: "11:45" });
  const running = await startTimer(page, run.id);

  await page.goto("/");

  await expectInSection(page, "Хронология", textOf(page, weekdayDateRu(ZONE)));
  await expect(page.getByRole("button", { name: SESSION_BLOCK })).toHaveCount(3);
  await expect(sessionBlock(page, "Anki", "10:00–10:30")).toHaveAttribute(
    "title",
    "Изменить сессию Anki, 10:00–10:30",
  );
  await expect(sessionBlock(page, "Anki", "11:15–11:45")).toBeVisible();
  await expect(sessionBlock(page, "Бег", runningRange(running))).toBeVisible();
  await expect(textOf(page, "Пропуск 45 мин")).toBeVisible();
  await expect(fillGapButton(page, "10:30–11:15")).toBeVisible();
  await expect(sessionBlock(page, "Anki", "16:00–16:30")).toHaveCount(0);
});

async function expectNoteFillsCard(
  card: Locator,
  note: string,
  expectedLines?: number,
): Promise<void> {
  await card.scrollIntoViewIfNeeded();
  await card.evaluate(() => document.fonts.ready);
  await expect(async () => {
    const { y, height } = await boxOf(card);
    const { top, bottom, lineHeight } = await textOf(card, note).evaluate((element) => {
      const text = document.createRange();
      text.selectNodeContents(element);
      const bounds = element.getBoundingClientRect();
      return {
        top: bounds.top,
        bottom: Math.min(bounds.bottom, text.getBoundingClientRect().bottom),
        lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
      };
    });
    expect(bottom - top).toBeGreaterThan(lineHeight);
    expect(bottom).toBeLessThanOrEqual(y + height);
    expect(y + height - bottom).toBeLessThan(lineHeight);
    if (expectedLines !== undefined) {
      expect((bottom - top) / lineHeight).toBeCloseTo(expectedLines, 1);
    }
  }).toPass({ timeout: 5000 });
}

test("1. длинная заметка занимает всю свободную высоту карточки сессии", async ({ page }) => {
  const task = await createTask(page, { title: "Home tasks" });
  const note = "Разобрал документы, оплатил счета и составил список покупок. ".repeat(16).trim();
  await addLocalSession(page, ZONE, task.id, { start: "09:55", end: "12:20", note });
  await page.goto("/");

  await expectNoteFillsCard(sessionBlock(page, task.title, "09:55–12:20"), note);
});

test("1. заметка заполняет карточку при переносе времени на телефоне и после расширения окна", async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const note = "Проверил макет и записал замечания. ".repeat(12).trim();
  for (const title of ["Макет", "Почта", "План"]) {
    const task = await createTask(page, { title });
    await addLocalSession(page, ZONE, task.id, { start: "10:00", end: "12:00", note });
  }
  await page.goto("/");

  const card = sessionBlock(page, "Макет", "10:00–12:00");
  await expectNoteFillsCard(card, note);

  await page.setViewportSize({ width: 1280, height: 720 });
  await expectNoteFillsCard(card, note, 4);
});

test("35. пауза 15 мин между сессиями пропуска не даёт", async ({ page }) => {
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:45", end: "11:15" });

  await page.goto("/");

  await expect(sessionBlock(page, "Anki", "10:45–11:15")).toBeVisible();
  await expect(page.getByRole("button", { name: FILL_GAP })).toHaveCount(0);
  await expect(page.getByText(/^Пропуск /)).toHaveCount(0);
});

test("3. у ночной сессии видны настоящие даты, автообновление и повторное открытие сохраняют правку", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Чтение" });
  const startedAt = localIso(ZONE, "23:30", 1);
  const endedAt = localIso(ZONE, "01:00");
  await addSession(page, task.id, { startedAt, endedAt });
  await page.goto("/");
  const week = group(page, "Неделя");
  const yesterday = new Date(startedAt).toLocaleDateString("ru-RU", {
    timeZone: ZONE.timezoneId,
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  if (yesterday.startsWith("воскресенье,")) await button(week, "Предыдущая неделя").click();
  await button(week, yesterday).click();
  await page.getByRole("button", { name: /^Изменить сессию Чтение,/ }).click();
  const form = dialog(page, "Сессия");
  const period = periodField(form);
  await expectPeriod(form, "23:30", "01:00");
  await expect(textOf(period, localDateRu(ZONE, startedAt))).toBeVisible();
  await expect(textOf(period, localDateRu(ZONE, endedAt))).toBeVisible();

  await period.press("Enter");
  const start = periodTime(form, "Начало");
  const end = periodTime(form, "Конец");
  await start.fill("23:40");
  await end.fill("01:15");
  const refresh = nextApiRead(page, 10_000);
  await returnToTab(page);
  await refresh;
  await expect(start).toHaveValue("23:40");
  await expect(end).toHaveValue("01:15");
  await button(form, "Готово").click();
  await expectPeriod(form, "23:40", "01:15");
  await period.press("Enter");
  await expect(start).toHaveValue("23:40");
  await expect(end).toHaveValue("01:15");
  await expect(group(form, "Начало")).toContainText(localDateRu(ZONE, startedAt));
  await expect(group(form, "Конец")).toContainText(localDateRu(ZONE, endedAt));
});

test("36. блок сессии открывает «Сессия» с её началом, концом, строкой задачи и «К задаче»; новое время конца видно в имени блока", async ({
  page,
}) => {
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await page.goto("/");

  await sessionBlock(page, "Anki", "10:00–10:30").click();

  const form = dialog(page, "Сессия");
  await expectPeriod(form, "10:00", "10:30");
  await expect(textOf(form, "Anki")).toBeVisible();
  await expect(link(form, "К задаче")).toBeVisible();

  await setPeriod(form, { end: "10:20" });
  await button(form, "Сохранить").click();

  await expect(form).toBeHidden();
  await expect(sessionBlock(page, "Anki", "10:00–10:20")).toBeVisible();
});

test("36. «К задаче» в диалоге «Сессия» открывает страницу задачи", async ({ page }) => {
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await page.goto("/");
  await sessionBlock(page, "Anki", "10:00–10:30").click();

  await link(dialog(page, "Сессия"), "К задаче").click();

  await expect(page).toHaveURL(urlMatching(`/tasks/${anki.id}`));
});

test("37. «Заполнить пропуск» открывает «Новая сессия» с границами пропуска и последней запущенной задачей, после сохранения пропуска нет, а новая сессия слита с соседней сессией этой задачи в один блок", async ({
  page,
}) => {
  const anki = await createTask(page, { title: "Anki" });
  const run = await createTask(page, { title: "Бег" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await addLocalSession(page, ZONE, run.id, { start: "11:15", end: "11:45" });
  await page.goto("/");

  const form = await openNewSessionWith(page, "Заполнить пропуск 10:30–11:15");

  await expectPeriod(form, "10:30", "11:15");
  await expect(button(form, "Задача: Бег")).toBeVisible();

  await button(form, "Сохранить").click();

  await expect(form).toBeHidden();
  await expect(fillGapButton(page, "10:30–11:15")).toHaveCount(0);
  await expect(sessionBlock(page, "Бег", "10:30–11:45")).toBeVisible();
  await expect(sessionBlock(page, "Бег", "10:30–11:15")).toHaveCount(0);
});

test("11. флажок в настройках трекера скрывает и возвращает пропуски и сохраняет значение после перезагрузки", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await addLocalSession(page, ZONE, anki.id, { start: "11:15", end: "11:45" });
  await page.goto("/settings");

  const sections = page.getByRole("navigation", { name: "Разделы настроек", exact: true });
  const expectedOrder = ["Notion", "Telegram-бот", "Трекер", "Язык"];
  await expect(sections.getByRole("link")).toContainText(expectedOrder);
  await link(sections, "Трекер").click();
  await expect(heading(page, "Трекер")).toBeInViewport();
  await expect(showGapsCheckbox(page)).toBeChecked();
  await expect(
    textOf(page, "Пустое время между сессиями от 20 минут, его можно заполнить в один клик"),
  ).toBeVisible();

  await context.setOffline(true);
  await expect(showGapsCheckbox(page)).toBeDisabled();
  await context.setOffline(false);

  await setShowGaps(page, false);
  await page.reload();
  await expect(showGapsCheckbox(page)).not.toBeChecked();
  await page.goto("/");

  await expect(heading(page, "Хронология")).toBeVisible();
  await expect(sessionBlock(page, "Anki", "10:00–10:30")).toBeVisible();
  await expect(sessionBlock(page, "Anki", "11:15–11:45")).toBeVisible();
  await expect(textOf(page, "Пропуск 45 мин")).toHaveCount(0);
  await expect(fillGapButton(page, "10:30–11:15")).toHaveCount(0);

  await page.goto("/settings");
  await setShowGaps(page, true);
  await page.goto("/");
  await expect(textOf(page, "Пропуск 45 мин")).toBeVisible();
  await expect(fillGapButton(page, "10:30–11:15")).toBeVisible();
});

test("STT-37. крестик скрывает один пропуск до изменения его границ", async ({ page, context }) => {
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:00", end: "10:30" });
  await addLocalSession(page, ZONE, anki.id, { start: "11:15", end: "11:45" });
  await addLocalSession(page, ZONE, anki.id, { start: "12:30", end: "13:00" });
  await page.goto("/");

  const hideLabel = "Скрыть пропуск 10:30–11:15";
  const hideGap = button(page, hideLabel);
  const targetGap = fillGapButton(page, "10:30–11:15");
  const otherGap = fillGapButton(page, "11:45–12:30");
  await expect(hideGap).toBeVisible();
  await expect(hideGap).toHaveAttribute("title", hideLabel);
  await expect(textOf(page, "Пропуск 45 мин")).toHaveCount(2);

  await context.setOffline(true);
  await expect(hideGap).toBeDisabled();
  await expect(targetGap).toBeEnabled();
  await context.setOffline(false);

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/hidden-gaps",
  );
  await hideGap.click();
  await expect(targetGap).toHaveCount(0);
  await expect(textOf(page, "Пропуск 45 мин")).toHaveCount(1);
  await expect(otherGap).toBeVisible();
  await expect(sessionBlock(page, "Anki", "10:00–10:30")).toBeVisible();
  await expect(sessionBlock(page, "Anki", "11:15–11:45")).toBeVisible();
  expect((await saved).status()).toBe(204);

  await page.reload();
  await expect(otherGap).toBeVisible();
  await expect(targetGap).toHaveCount(0);

  await page.goto("/settings");
  await setShowGaps(page, false);
  await setShowGaps(page, true);
  await page.goto("/");
  await expect(otherGap).toBeVisible();
  await expect(targetGap).toHaveCount(0);

  await sessionBlock(page, "Anki", "11:15–11:45").click();
  const form = dialog(page, "Сессия");
  await setPeriod(form, { start: "11:20" });
  await button(form, "Сохранить").click();

  await expect(form).toBeHidden();
  await expect(textOf(page, "Пропуск 50 мин")).toBeVisible();
  await expect(fillGapButton(page, "10:30–11:20")).toBeVisible();
});

test("STT-37. на телефоне можно скрыть видимый пропуск после короткой сессии", async ({ page }) => {
  await page.setViewportSize(PHONE_VIEWPORT);
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, anki.id, { start: "10:29", end: "10:30" });
  await addLocalSession(page, ZONE, anki.id, { start: "11:25", end: "11:55" });
  await page.goto("/");

  const hideGap = button(page, "Скрыть пропуск 10:30–11:25");
  await expect(hideGap).toBeVisible();
  await expectNoHorizontalScroll(page);
  await hideGap.click();
  await expect(fillGapButton(page, "10:30–11:25")).toHaveCount(0);

  await sessionBlock(page, "Anki", "10:29–10:30").click();
  await expect(dialog(page, "Сессия")).toBeVisible();
});

test("38. «Добавить вручную» и «Сессия» открывают пустую форму с панелью выбора задачи", async ({
  page,
}) => {
  const sport = await createProject(page, { name: "Спорт" });
  await createTask(page, { title: "Беговая дорожка", projectId: sport.id });
  await createTask(page, { title: "Anki" });
  await page.goto("/");

  for (const opener of ["Добавить вручную", "Сессия"]) {
    const form = await openNewSessionWith(page, opener);

    await expect(textOf(periodField(form), "ЧЧ:ММ")).toHaveCount(2);
    await expect(textOf(form, "Задача")).toBeVisible();
    const picker = await openSessionTaskPicker(form);
    const tree = group(picker, "Проекты и задачи");
    await button(tree, "Без проекта").click();
    await expect(button(group(tree, "Без проекта"), "Выбрать задачу: Anki")).toBeVisible();

    await button(tree, "Спорт").click();
    await button(group(tree, "Спорт"), "Выбрать задачу: Беговая дорожка").click();

    await expect(picker).toBeHidden();
    await expect(button(form, "Задача: Беговая дорожка · Спорт")).toBeFocused();

    await button(form, "Закрыть").click();
    await expect(form).toBeHidden();
  }
});

test("38. у пользователя, который ничего не запускал, задача не выбрана и «Сохранить» выключена при заполненных начале и конце", async ({
  page,
}) => {
  await createTask(page, { title: "Anki" });
  await page.goto("/");
  const form = await openNewSessionWith(page, "Добавить вручную");
  const save = button(form, "Сохранить");

  await expect(button(form, "Задача: Выбери задачу")).toBeVisible();
  await setPeriod(form, { start: "10:00", end: "10:40" });
  await expect(save).toBeDisabled();

  const picker = await openSessionTaskPicker(form);
  await button(group(picker, "Проекты и задачи"), "Без проекта").click();
  await button(group(picker, "Без проекта"), "Выбрать задачу: Anki").click();
  await expect(save).toBeEnabled();
  await save.click();

  await expect(form).toBeHidden();
  await expect(sessionBlock(page, "Anki", "10:00–10:40")).toBeVisible();
});

test("STT-38. в панели диалога работает поиск с клавиатуры, Enter выбирает задачу", async ({
  page,
}) => {
  const sport = await createProject(page, { name: "Спорт" });
  await createTask(page, { title: "Беговая дорожка", projectId: sport.id });
  await createTask(page, { title: "Разминка", projectId: sport.id });
  await createTask(page, { title: "Anki" });
  await page.goto("/");

  const form = await openNewSessionWith(page, "Добавить вручную");
  const picker = await openSessionTaskPicker(form);
  const search = field(picker, "Поиск задач");
  await expect(search).toHaveAttribute("placeholder", "Найди задачу");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await page.keyboard.press("KeyN");
  await expect(search).toHaveValue("n");
  await expect(form).toBeVisible();

  await search.fill("xyz");
  await expect(textOf(picker, "Таких задач нет")).toBeVisible();
  await expect(button(picker, "Создать «xyz»")).toHaveCount(0);
  await search.press("Tab");
  await expect(periodField(form)).toBeFocused();
  await expect(picker).toBeHidden();

  await openSessionTaskPicker(form);
  const found = group(picker, "Найдено");
  const treadmill = button(found, "Выбрать задачу: Беговая дорожка");
  await search.fill("#спорт");
  await expect(treadmill).toBeVisible();
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(button(form, "Задача: Разминка · Спорт")).toBeFocused();

  await openSessionTaskPicker(form);
  await search.fill("бег");
  await expect(treadmill).toBeVisible();
  await expect(button(found, "Выбрать задачу: Anki")).toHaveCount(0);
  await search.press("Enter");

  const taskField = button(form, "Задача: Беговая дорожка · Спорт");
  await expect(picker).toBeHidden();
  await expect(taskField).toHaveAttribute("aria-expanded", "false");
  await expect(taskField).toBeFocused();
  expect(await activeTimers(page)).toHaveLength(0);
});

test("STT-38. «Добавить вручную» предлагает последнюю задачу, Esc и клик мимо сохраняют выбор", async ({
  page,
}) => {
  const run = await createTask(page, { title: "Бег" });
  await startTimer(page, run.id);
  await page.goto("/");

  const form = await openNewSessionWith(page, "Добавить вручную");
  const taskField = button(form, "Задача: Бег");
  await expect(taskField).toBeVisible();
  const picker = await openSessionTaskPicker(form);

  await page.keyboard.press("Escape");

  await expect(form).toBeVisible();
  await expect(picker).toBeHidden();
  await expect(taskField).toHaveAttribute("aria-expanded", "false");
  await expect(taskField).toBeFocused();

  await openSessionTaskPicker(form);
  await heading(form, "Новая сессия").click();

  await expect(picker).toBeHidden();
  await expect(taskField).toHaveAttribute("aria-expanded", "false");
});

test("8. отмена поиска сохраняет задачу, Enter меняет только задачу без записи сессии", async ({
  page,
}) => {
  const run = await createTask(page, { title: "Бег" });
  const report = await createTask(page, { title: "Отчёт" });
  const previous = await addLocalSession(page, ZONE, run.id, { start: "09:00", end: "09:30" });
  await page.goto("/");
  const form = await openNewSessionWith(page, "Добавить вручную");
  await setPeriod(form, { start: "10:00", end: "10:45" });
  await field(form, "Заметка").fill("Сверил итоги недели");

  for (const action of ["Escape", "Заголовок", "Enter"]) {
    const picker = await openSessionTaskPicker(form);
    const search = field(picker, "Поиск задач");
    await search.fill(report.title);
    await expect(button(group(picker, "Найдено"), "Выбрать задачу: Отчёт")).toBeVisible();
    if (action === "Заголовок") await heading(form, "Новая сессия").click();
    else await search.press(action);

    await expect(picker).toBeHidden();
    await expect(form).toBeVisible();
    const selected = button(form, action === "Enter" ? "Задача: Отчёт" : "Задача: Бег");
    await expect(selected).toBeVisible();
    if (action !== "Заголовок") await expect(selected).toBeFocused();
    await expectPeriod(form, "10:00", "10:45");
    await expect(field(form, "Заметка")).toHaveValue("Сверил итоги недели");
  }
  expect(await activeTimers(page)).toEqual([]);
  expect(await taskSessions(page, run.id)).toMatchObject([{ id: previous.id }]);
  expect(await taskSessions(page, report.id)).toEqual([]);
});

test("STT-38. в панели можно выбрать закреплённую и идущую задачу, действий запуска нет", async ({
  page,
}) => {
  const sport = await createProject(page, { name: "Спорт" });
  const run = await createTask(page, { title: "Бег", projectId: sport.id });
  const anki = await createTask(page, { title: "Anki" });
  await addLocalSession(page, ZONE, run.id, { start: "10:00", end: "10:30" });
  await pinTask(page, run.id);
  const running = await startTimer(page, anki.id);
  await page.goto("/");

  const form = await openNewSessionWith(page, "Добавить вручную");
  const picker = await openSessionTaskPicker(form);
  const recent = group(picker, "Недавние");
  const recentRun = button(recent, "Выбрать задачу: Бег");
  await expect(textOf(recentRun, "Спорт")).toBeVisible();
  await expect(textOf(recentRun, "30 мин")).toBeVisible();
  await expect(group(picker, "Проекты и задачи")).toBeVisible();
  await expect(textOf(picker, "выбор")).toBeVisible();
  await expect(picker.getByText(/^Esc\s*закрыть$/)).toBeVisible();
  await expect(picker.getByText(/сразу в проект$/)).toHaveCount(0);

  for (const name of [
    "Создать",
    "Новая задача",
    "Новый проект",
    "Добавить из Notion",
    "Закрепить: Anki",
    "Открепить: Бег",
    "Действия с проектом Спорт",
    "Изменить размер панели",
    "Уже идёт: Anki",
  ]) {
    await expect(button(picker, name)).toHaveCount(0);
  }
  await expect(link(picker, "Открыть задачу: Anki")).toHaveCount(0);

  await button(group(picker, "Закреплённые"), "Выбрать задачу: Бег").click();
  await expect(button(form, "Задача: Бег · Спорт")).toBeVisible();
  await openSessionTaskPicker(form);
  await button(recent, "Выбрать задачу: Anki").click();

  await expect(picker).toBeHidden();
  await expect(button(form, "Задача: Anki")).toBeFocused();
  expect((await activeTimers(page)).map((session) => session.id)).toEqual([running.id]);
});

for (const viewport of [{ width: 1280, height: 720 }, PHONE_VIEWPORT]) {
  test(`7. при ширине ${viewport.width} px список прокручивается внутри панели, форма остаётся на месте`, async ({
    page,
  }) => {
    test.slow();
    await page.setViewportSize(viewport);
    await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        createTask(page, {
          title: `Длинное название задачи ${index}, которое не помещается в одну строку на телефоне`,
        }),
      ),
    );
    await page.goto("/");

    for (const opener of ["Добавить вручную", "Сессия"]) {
      const form = await openNewSessionWith(page, opener);
      await page.evaluate(() => document.fonts.ready);
      const taskField = button(form, "Задача: Выбери задачу");
      const taskFieldBox = await boxOf(taskField);
      const controls = [form, periodField(form), field(form, "Заметка")];
      const before = await Promise.all(
        controls.map(async (control) => ({ control, box: await boxOf(control) })),
      );
      const formScrollHeight = await form.evaluate((element) => element.scrollHeight);
      const expectFormUnchanged = async (): Promise<void> => {
        for (const { control, box } of before) await expectBox(control, box);
        await expectPx(() => form.evaluate((element) => element.scrollHeight), formScrollHeight);
      };

      const picker = await openSessionTaskPicker(form);
      await expect(field(picker, "Поиск задач")).toHaveAttribute("placeholder", "Найди задачу");
      await button(group(picker, "Проекты и задачи"), "Без проекта").click();
      await expect(picker).toBeInViewport({ ratio: 1 });
      const pickerBox = await boxOf(picker);
      if (viewport.width >= 768) {
        await expect(textOf(form, "Задача")).toBeVisible();
        await expectBox(picker, { width: 640, y: taskFieldBox.y });
        expect(pickerBox.width).toBeGreaterThan(taskFieldBox.width);
        expect(
          Math.abs(pickerBox.x + pickerBox.width / 2 - taskFieldBox.x - taskFieldBox.width / 2),
        ).toBeLessThanOrEqual(1);
        expect(pickerBox.x).toBeGreaterThanOrEqual(15);
        expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(viewport.width - 15);
        await expectFormUnchanged();
        expect(
          await picker.evaluate(
            (element, box) => {
              const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
              return element.contains(hit);
            },
            await boxOf(periodField(form)),
          ),
        ).toBe(true);
      } else {
        await expectBox(picker, { x: 0, y: 0, ...viewport });
      }
      await expect.poll(() => listHeight(page)).toBeGreaterThan(0);
      const rows = picker.getByRole("button", { name: /^Выбрать задачу: / });
      await expect(rows).toHaveCount(30);
      await expect(rows.last()).not.toBeInViewport();
      await rows.last().scrollIntoViewIfNeeded();
      await expect(rows.last()).toBeInViewport();
      await expectBox(picker, pickerBox);
      await expect(field(picker, "Поиск задач")).toBeInViewport();
      await expect
        .poll(() => picker.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBe(0);
      await expectNoHorizontalScroll(page);

      if (viewport.width >= 768 && opener === "Сессия") {
        await page.setViewportSize(PHONE_VIEWPORT);
        await expectBox(picker, { x: 0, y: 0, ...PHONE_VIEWPORT });
        await expect(picker).toBeInViewport({ ratio: 1 });
        await expect(button(picker, "Отмена")).toBeVisible();
        await page.setViewportSize(viewport);
        await expectBox(picker, pickerBox);
        await expect(button(picker, "Отмена")).toBeHidden();
        await expect(rows).toHaveCount(30);
      }
      await page.keyboard.press("Escape");
      await expect(taskField).toBeFocused();
      await expectBox(taskField, taskFieldBox);
      await expectFormUnchanged();
      await button(form, "Закрыть").click();
      await expect(form).toBeHidden();
    }
  });
}
