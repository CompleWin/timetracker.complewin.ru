import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  activeTimers,
  addSession,
  createProject,
  createTask,
  setTimeZone,
  startTimer,
  taskSessions,
} from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { clockIn } from "./helpers/clock.ts";
import { MOSCOW_TIME_ZONE, moscowIso } from "./helpers/moscow-time.ts";
import { editSessionById } from "./helpers/offline-queue.ts";
import { expectPeriod, periodField, setPeriod } from "./helpers/period.ts";
import { openPicker } from "./helpers/picker.ts";
import { boxOf, expectPx } from "./helpers/picker-size.ts";
import { byDayIsland, openTaskPage } from "./helpers/task-page.ts";
import {
  firstHourMark,
  lastHourMark,
  middleOf,
  sessionBlock,
  timeScale,
  timeline,
} from "./helpers/timeline.ts";
import { button, dialog, field, group, island, region, runningNow, textOf } from "./helpers/ui.ts";

const START = moscowIso("2026-11-29T23:30");
const MIDNIGHT = moscowIso("2026-11-30T00:00");
const END = moscowIso("2026-11-30T01:00");
const NOON = new Date(moscowIso("2026-11-30T12:00")).toISOString();
const PROJECT = "Учёба";
const TITLE = "Чтение";
const NOTE = "Глава 3";
const TODAY = "Сводка за сегодня";
const YESTERDAY = "Сводка за 29 ноября";

test.use({ timezoneId: "Etc/UTC", serviceWorkers: "block" });

test.beforeEach(async ({ page }) => {
  await loginAs(page);
  await setTimeZone(page, MOSCOW_TIME_ZONE);
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function openHome(page: Page, now: string | (() => Promise<string>) = NOON) {
  await page.route("**/api/**", async (route) => {
    const response = await route.fetch();
    const serverNow = typeof now === "string" ? now : await now();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "x-server-now": serverNow },
    });
  });
  await page.goto("/");
}

async function addNightSession(page: Page) {
  const project = await createProject(page, { name: PROJECT });
  const task = await createTask(page, { title: TITLE, projectId: project.id });
  const session = await addSession(page, task.id, { startedAt: START, endedAt: END, note: NOTE });
  return { task, session };
}

async function selectYesterday(page: Page, date = "29 ноября") {
  const week = group(page, "Неделя");
  await button(week, "Предыдущая неделя").click();
  await button(week, `воскресенье, ${date}`).click();
  await expect(island(page, `Сводка за ${date}`)).toBeVisible();
}

async function expectDay(summary: Locator, duration: string) {
  await expect(textOf(summary, "1 сессия")).toBeVisible();
  await expect(textOf(summary, duration).first()).toBeVisible();
}

async function expectBar(chart: Locator, date: string, duration: string) {
  await expect(chart.getByTitle(`${date}: ${duration}`, { exact: true })).toBeVisible();
}

async function expectNightBlock(page: Page, range: string, duration: string, summary: string) {
  const block = sessionBlock(page, TITLE, range);
  await expect(block).toHaveAttribute("title", `Изменить сессию ${TITLE}, ${range}`);
  await expect(block).toContainText(duration);
  const day = island(page, summary);
  await expectDay(day, duration);
  await expect(textOf(day, PROJECT)).toBeVisible();
  await expect(textOf(day, duration)).toHaveCount(2);
}

test("1. хронология, сводка, проект и задача учитывают 30 минут до полуночи и час после", async ({
  page,
}) => {
  const { task } = await addNightSession(page);
  await openHome(page);

  await expectNightBlock(page, "00:00–01:00", "1 ч", TODAY);
  const morning = sessionBlock(page, TITLE, "00:00–01:00");
  await expect(morning).toContainText("00:00–01:00");
  await expectPx(async () => (await boxOf(morning)).y - middleOf(await firstHourMark(page)), 0);
  await expectBar(island(page, TODAY), "29.11", "30 мин");
  await expectBar(island(page, TODAY), "30.11", "1 ч");
  await openPicker(page);
  await expect(textOf(group(page, "Недавние"), "1 ч")).toBeVisible();
  await page.keyboard.press("Escape");

  await selectYesterday(page);
  await expectNightBlock(page, "23:30–00:00", "30 мин", YESTERDAY);
  const evening = sessionBlock(page, TITLE, "23:30–00:00");
  await expectPx(async () => middleOf(await lastHourMark(page)) - (await boxOf(evening)).y, 32);
  await expectBar(island(page, YESTERDAY), "29.11", "30 мин");

  await openTaskPage(page, task);
  await expect(textOf(page, "сегодня 1 ч · 1 сессия")).toBeVisible();
  await expectBar(byDayIsland(page), "29.11", "30 мин");
  await expectBar(byDayIsland(page), "30.11", "1 ч");
});

test("2. без перезагрузки в 00:20 за сегодня учтено 20 минут, общий таймер идёт 50 минут", async ({
  page,
}) => {
  const task = await createTask(page, { title: TITLE });
  const running = await startTimer(page, task.id);
  await editSessionById(page, running.id, { startedAt: START });
  const time = Date.parse(MIDNIGHT) - 10_000;
  await page.clock.install({ time: time - 60_000 });
  await page.clock.pauseAt(time);
  await openHome(page, () => page.evaluate(() => new Date().toISOString()));
  await expect(sessionBlock(page, TITLE, "23:30–идёт")).toBeVisible();
  let reloaded = false;
  page.on("load", () => {
    reloaded = true;
  });

  await page.clock.fastForward(20 * 60_000 + 10_000);

  const block = sessionBlock(page, TITLE, "00:00–идёт");
  await expect(block).toBeVisible();
  await expect(clockIn(block)).toHaveText("0:20:00");
  await expectDay(island(page, TODAY), "20 мин");
  await expectBar(island(page, TODAY), "29.11", "30 мин");
  await expectBar(island(page, TODAY), "30.11", "20 мин");
  await expect(clockIn(runningNow(page))).toHaveText("0:50:00");
  await selectYesterday(page);
  await expect(sessionBlock(page, TITLE, "23:30–00:00")).toBeVisible();
  await expectDay(island(page, YESTERDAY), "30 мин");
  expect(await activeTimers(page)).toMatchObject([{ id: running.id, endedAt: null }]);
  expect(reloaded).toBe(false);
});

test("3. оба блока открывают одну сессию, правка пересчитывает оба дня и полное время в журнале", async ({
  page,
}) => {
  const { task, session } = await addNightSession(page);
  await openHome(page);
  const form = dialog(page, "Сессия");
  for (const range of ["00:00–01:00", "23:30–00:00"]) {
    await sessionBlock(page, TITLE, range).click();
    await expectPeriod(form, "23:30", "01:00");
    await expect(textOf(periodField(form), "29.11.2026")).toBeVisible();
    await expect(textOf(periodField(form), "30.11.2026")).toBeVisible();
    await expect(field(form, "Заметка")).toHaveValue(NOTE);
    if (range.startsWith("00:00")) {
      await button(form, "Закрыть").click();
      await selectYesterday(page);
    }
  }

  await setPeriod(form, { start: "23:40", end: "01:15" });
  await field(form, "Заметка").fill("Глава 4");
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();

  await expectNightBlock(page, "23:40–00:00", "20 мин", YESTERDAY);
  await button(page, "Сегодня").click();
  await expectNightBlock(page, "00:00–01:15", "1 ч 15 мин", TODAY);
  await expectBar(island(page, TODAY), "29.11", "20 мин");
  await expect
    .poll(() => taskSessions(page, task.id))
    .toMatchObject([
      {
        id: session.id,
        startedAt: "2026-11-29T20:40:00.000Z",
        endedAt: "2026-11-29T22:15:00.000Z",
        note: "Глава 4",
      },
    ]);

  await openTaskPage(page, task);
  await expect(page.getByRole("button", { name: /^Изменить сессию / })).toHaveCount(1);
  await expect(textOf(page, "23:40–30.11 01:15")).toBeVisible();
  await expect(textOf(page, "Глава 4")).toBeVisible();
  await expect(textOf(page, "Всего: 1 ч 35 мин")).toBeVisible();
});

test("4. начало и конец ровно в полночь не создают лишних блоков или сессий в сводке", async ({
  page,
}) => {
  const first = await createTask(page, { title: "До полуночи" });
  const second = await createTask(page, { title: "После полуночи" });
  await addSession(page, first.id, { startedAt: START, endedAt: MIDNIGHT });
  await addSession(page, second.id, { startedAt: MIDNIGHT, endedAt: END });
  await openHome(page);

  const blocks = timeScale(page).getByRole("button", { name: /^Изменить сессию / });
  await expect(sessionBlock(page, second.title, "00:00–01:00")).toBeVisible();
  await expect(blocks).toHaveCount(1);
  await expectDay(island(page, TODAY), "1 ч");
  await selectYesterday(page);
  await expect(sessionBlock(page, first.title, "23:30–00:00")).toBeVisible();
  await expect(blocks).toHaveCount(1);
  await expectDay(island(page, YESTERDAY), "30 мин");
});

test("4. сессия до начала загруженного периода видна в день запуска, полные сутки и день окончания", async ({
  page,
}) => {
  const task = await createTask(page, { title: TITLE });
  await addSession(page, task.id, { startedAt: moscowIso("2026-11-15T23:30"), endedAt: END });
  await openHome(page);

  await expect(sessionBlock(page, TITLE, "00:00–01:00")).toBeVisible();
  await expectDay(island(page, TODAY), "1 ч");
  await expectBar(island(page, TODAY), "24.11", "24 ч");
  await selectYesterday(page);
  await expect(sessionBlock(page, TITLE, "00:00–00:00")).toBeVisible();
  await expectDay(island(page, YESTERDAY), "24 ч");

  await button(timeline(page), "Выбрать день: воскресенье, 29 ноября").click();
  await button(region(page, "Календарь"), "воскресенье, 15 ноября").click();
  await expect(sessionBlock(page, TITLE, "23:30–00:00")).toBeVisible();
  await expectDay(island(page, "Сводка за 15 ноября"), "30 мин");

  await openTaskPage(page, task);
  await expectBar(byDayIsland(page), "17.11", "24 ч");
  await expectBar(byDayIsland(page), "30.11", "1 ч");
});

for (const { date, shortDate, startedAt, endedAt, duration } of [
  {
    date: "30 марта",
    shortDate: "30.03",
    startedAt: "2025-03-29T23:30:00+01:00",
    endedAt: "2025-03-31T01:00:00+02:00",
    duration: "23 ч",
  },
  {
    date: "26 октября",
    shortDate: "26.10",
    startedAt: "2025-10-25T23:30:00+02:00",
    endedAt: "2025-10-27T01:00:00+01:00",
    duration: "25 ч",
  },
]) {
  test(`4. в Берлине ${date} 2025 года полные сутки сессии занимают ${duration}`, async ({
    page,
  }) => {
    await setTimeZone(page, "Europe/Berlin");
    const task = await createTask(page, { title: TITLE });
    await addSession(page, task.id, { startedAt, endedAt });
    await openHome(page, new Date(endedAt).toISOString());

    await selectYesterday(page, date);
    await expect(sessionBlock(page, TITLE, "00:00–00:00")).toContainText(duration);
    const summary = island(page, `Сводка за ${date}`);
    await expectDay(summary, duration);
    await expectBar(summary, shortDate, duration);
  });
}

test("5. с 00:15 до 00:45 блоки идут рядом, сводка учитывает полчаса параллельно, пропуска нет", async ({
  page,
}) => {
  await addNightSession(page);
  const other = await createTask(page, { title: "Записи" });
  await addSession(page, other.id, {
    startedAt: moscowIso("2026-11-30T00:15"),
    endedAt: moscowIso("2026-11-30T00:45"),
  });
  await openHome(page);

  const first = sessionBlock(page, TITLE, "00:00–01:00");
  const second = sessionBlock(page, other.title, "00:15–00:45");
  await first.scrollIntoViewIfNeeded();
  await expectPx(async () => (await boxOf(second)).y - (await boxOf(first)).y, 16);
  const [a, b] = await Promise.all([boxOf(first), boxOf(second)]);
  expect(Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)).toBeLessThanOrEqual(0.5);
  expect(b.y + b.height).toBeLessThanOrEqual(a.y + a.height);
  await expect(timeScale(page).getByRole("button", { name: /^Заполнить пропуск / })).toHaveCount(0);
  await expect(textOf(island(page, TODAY), "2 сессии · параллельно 30 мин")).toBeVisible();
  await expect(textOf(island(page, TODAY), "1 ч 30 мин")).toBeVisible();
});
