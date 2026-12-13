import { expect, test, type Page } from "@playwright/test";
import { activeTimers, createProject, createTask, startTimer } from "./helpers/api.ts";
import { addLocalSession, afternoonZone, localTime, loginInZone } from "./helpers/afternoon.ts";
import { clockIn, expectClockTicks } from "./helpers/clock.ts";
import {
  expectPickerClosed,
  openPicker,
  pickerTrigger,
  startFromPicker,
  taskSearch,
} from "./helpers/picker.ts";
import { bottomEdge, boxOf, expectBox, pickerRegion } from "./helpers/picker-size.ts";
import { button, group, link, menuItem, region, runningNow, textOf } from "./helpers/ui.ts";
import { urlMatching } from "./helpers/url.ts";

const ZONE = afternoonZone();
const ANY_RUNNING_REGION = /^Сейчас ид/;

test.use({ timezoneId: ZONE.timezoneId, viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

async function launchBounds(page: Page) {
  const trigger = pickerTrigger(page);
  const manual = button(page, "Добавить вручную");
  await expect(trigger).toBeVisible();
  await expect(group(page, "Неделя")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const island = page
    .locator("*")
    .filter({ has: trigger })
    .filter({ has: manual })
    .filter({ hasNot: group(page, "Неделя") })
    .first();
  return { island: await boxOf(island), trigger: await boxOf(trigger) };
}

async function expectInlineSearch(page: Page, bounds: Awaited<ReturnType<typeof launchBounds>>) {
  const panel = pickerRegion(page);
  const search = taskSearch(page);
  await expect(pickerTrigger(page)).toBeHidden();
  await expect(button(page, "Добавить вручную")).toBeHidden();
  await expect(textOf(page, "N")).toBeHidden();
  await expect(search).toHaveCount(1);
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute("placeholder", "Найди задачу или напиши новую");
  await expectBox(search, { x: bounds.trigger.x, y: bounds.trigger.y });
  await expectBox(panel, { x: bounds.island.x, width: bounds.island.width });
  const create = await boxOf(button(panel, "Создать"));
  const input = await boxOf(search);
  expect(create.x).toBeGreaterThanOrEqual(input.x + input.width - 1);
}

test("1. поиск занимает место строки запуска и не сдвигает неделю", async ({ page }) => {
  for (const [index, title] of ["Почта", "Заявки", "Бег"].entries()) {
    const task = await createTask(page, { title });
    await addLocalSession(page, ZONE, task.id, { start: `10:${index}0`, end: `10:${index}5` });
  }
  await page.goto("/");
  const bounds = await launchBounds(page);
  const week = group(page, "Неделя");
  const weekBox = await boxOf(week);
  await openPicker(page);

  await expectInlineSearch(page, bounds);
  await expectBox(pickerRegion(page), { y: bounds.island.y, width: 860 });
  await expectBox(week, weekBox);
  const coversWeek = await pickerRegion(page).evaluate((panel, box) => {
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return panel.contains(hit);
  }, weekBox);
  expect(coversWeek).toBe(true);
  await taskSearch(page).click();
  await expect(taskSearch(page)).toBeFocused();
  await expect(pickerRegion(page)).toBeVisible();

  await button(pickerRegion(page), "Создать").click();
  await expect(menuItem(page, "Новая задача")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menuItem(page, "Новая задача")).toBeHidden();
  await expect(pickerRegion(page)).toBeVisible();
});

test("2. N открывает пустой поиск под таймером, Esc и клик снаружи возвращают строку запуска", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Почта" });
  const running = await startTimer(page, task.id);
  await page.goto("/");
  const timers = runningNow(page);
  const bounds = await launchBounds(page);
  const before = await boxOf(timers);

  await page.keyboard.press("KeyN");
  await expectInlineSearch(page, bounds);
  await expectBox(timers, before);
  expect((await boxOf(pickerRegion(page))).y).toBeGreaterThanOrEqual(
    (await bottomEdge(timers)) - 1,
  );
  await taskSearch(page).fill("Отчёт");
  await page.keyboard.press("Escape");
  await expectPickerClosed(page);
  await expect(pickerTrigger(page)).toBeFocused();

  await openPicker(page);
  await expect(taskSearch(page)).toHaveValue("");
  await page.mouse.click(1, 1);
  await expectPickerClosed(page);
  await expect(pickerTrigger(page)).toBeEnabled();
  await expect(button(page, "Добавить вручную")).toBeEnabled();
  await expectBox(timers, before);
  await expectClockTicks(clockIn(timers));
  expect(await activeTimers(page)).toMatchObject([{ id: running.id }]);
});

test("3. запуск найденного Отчёта закрывает поиск и оставляет один таймер над кнопками", async ({
  page,
}) => {
  const report = await createTask(page, { title: "Отчёт" });
  await page.goto("/");
  await startFromPicker(page, report.title);

  await expect(link(runningNow(page), report.title)).toBeVisible();
  expect(await activeTimers(page)).toMatchObject([{ taskId: report.id, endedAt: null }]);
  const bottom = await bottomEdge(runningNow(page));
  for (const action of [pickerTrigger(page), button(page, "Добавить вручную")]) {
    expect((await boxOf(action)).y).toBeGreaterThanOrEqual(bottom - 1);
  }
});

test("19. без идущих таймеров региона «Сейчас идёт» нет, триггер панели выбора и «Добавить вручную» видны", async ({
  page,
}) => {
  await createTask(page, { title: "Anki" });
  await page.goto("/");

  await expect(pickerTrigger(page)).toBeVisible();
  await expect(button(page, "Добавить вручную")).toBeVisible();
  await expect(page.getByRole("region", { name: ANY_RUNNING_REGION })).toHaveCount(0);
});

test("19. с одним идущим таймером кнопки «Остановить все» нет", async ({ page }) => {
  const anki = await createTask(page, { title: "Anki" });
  await startTimer(page, anki.id);
  await page.goto("/");

  await expect(link(runningNow(page), "Anki")).toBeVisible();
  await expect(button(page, "Остановить все")).toHaveCount(0);
});

test("20. два таймера стоят в регионе «Сейчас идут · 2» по порядку запуска, «Остановить все» останавливает оба", async ({
  page,
}) => {
  const treadmill = await createTask(page, { title: "Беговая дорожка" });
  const anki = await createTask(page, { title: "Anki" });
  await startTimer(page, treadmill.id);
  await startTimer(page, anki.id);
  await page.goto("/");

  const running = region(page, "Сейчас идут · 2");
  await expect(running.getByRole("link")).toHaveText(["Беговая дорожка", "Anki"]);

  await button(running, "Остановить все").click();

  await expect(page.getByRole("region", { name: ANY_RUNNING_REGION })).toHaveCount(0);
  await expect.poll(() => activeTimers(page)).toEqual([]);
});

test("21. в строке идущего таймера задачи проекта «Языки» видны «Языки» и «с <время запуска>», название ведёт на страницу задачи", async ({
  page,
}) => {
  const languages = await createProject(page, { name: "Языки" });
  const anki = await createTask(page, { title: "Anki", projectId: languages.id });
  const running = await startTimer(page, anki.id);
  await page.goto("/");

  const row = runningNow(page);
  await expect(textOf(row, "Языки")).toBeVisible();
  await expect(textOf(row, `с ${localTime(ZONE, running.startedAt)}`)).toBeVisible();

  await link(row, "Anki").click();

  await expect(page).toHaveURL(urlMatching(`/tasks/${anki.id}`));
});
