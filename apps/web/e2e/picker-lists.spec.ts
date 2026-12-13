import { expect, test, type Locator, type Page } from "@playwright/test";
import { goToSection } from "./helpers/account-menu.ts";
import {
  activeTimers,
  archiveProject,
  archiveTask,
  createProject,
  createTask,
  currentUser,
  pinTask,
} from "./helpers/api.ts";
import { addLocalSession, afternoonZone, loginInZone } from "./helpers/afternoon.ts";
import { foundTasks, openPicker, projectTree, taskSearch } from "./helpers/picker.ts";
import { pickerRegion } from "./helpers/picker-size.ts";
import { button, chooseRadio, dialog, group, link, textOf } from "./helpers/ui.ts";

const ZONE = afternoonZone();
const MODES = ["Главная", "Новая сессия"] as const;
type Mode = (typeof MODES)[number];
const TITLES = [
  "Японский",
  "Бег",
  "Почта",
  "Созвон",
  "Макет",
  "Встреча",
  "Заявки",
  "Бюджет",
  "Аналитика",
  "Чтение",
  "Смета",
  "Анкета",
];

test.use({ timezoneId: ZONE.timezoneId });

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

function rowName(mode: Mode, title: string): string {
  return mode === "Главная" ? `Запустить таймер: ${title}` : `Выбрать задачу: ${title}`;
}

async function openChoice(page: Page, mode: Mode, selected = "Выбери задачу"): Promise<void> {
  if (mode === "Главная") {
    await openPicker(page);
  } else {
    await button(page, "Добавить вручную").click();
    const trigger = button(dialog(page, mode), `Задача: ${selected}`);
    await trigger.click();
    await expect(trigger).toBeHidden();
  }
  await expect(taskSearch(page)).toBeFocused();
  await expect(taskSearch(page)).toHaveValue("");
}

async function closeChoice(page: Page, mode: Mode): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(pickerRegion(page)).toBeHidden();
  if (mode === "Новая сессия") {
    const form = dialog(page, mode);
    await button(form, "Закрыть").click();
    await expect(form).toBeHidden();
  }
}

async function expectProjects(page: Page, mode: Mode, expanded: string[] = []): Promise<void> {
  const tree = projectTree(page);
  for (const [name, title] of [
    ["Спорт", "Бег"],
    ["Учёба", "Чтение"],
    ["Без проекта", "Почта"],
  ] as const) {
    const open = expanded.includes(name);
    await expect(button(tree, name)).toHaveAttribute("aria-expanded", String(open));
    await expect(button(tree, rowName(mode, title))).toBeVisible({ visible: open });
  }
}

for (const mode of MODES) {
  test(`9. ${mode}. Поиск сохраняет раскрытые проекты до закрытия панели`, async ({ page }) => {
    const sport = await createProject(page, { name: "Спорт" });
    const study = await createProject(page, { name: "Учёба" });
    await createTask(page, { title: "Бег", projectId: sport.id });
    await createTask(page, { title: "Чтение", projectId: study.id });
    await createTask(page, { title: "Почта" });
    await page.goto("/");
    await openChoice(page, mode);
    await expectProjects(page, mode);

    const tree = projectTree(page);
    await button(tree, "Учёба").click();
    await expectProjects(page, mode, ["Учёба"]);
    await taskSearch(page).fill("Бег");
    await expect(button(foundTasks(page), rowName(mode, "Бег"))).toBeVisible();
    await taskSearch(page).clear();
    await expectProjects(page, mode, ["Учёба"]);
    await button(tree, "Учёба").click();
    await expectProjects(page, mode);
    await button(tree, "Спорт").click();
    await expectProjects(page, mode, ["Спорт"]);
    await button(tree, "Без проекта").click();
    await expectProjects(page, mode, ["Спорт", "Без проекта"]);
    await page.keyboard.press("Escape");
    await expect(pickerRegion(page)).toBeHidden();
    if (mode === "Главная") await openPicker(page);
    else await button(dialog(page, mode), "Задача: Выбери задачу").click();
    await expectProjects(page, mode);
  });

  test(`9. ${mode}. Единственная группа без проекта свёрнута, скрытые строки недоступны с клавиатуры`, async ({
    page,
  }) => {
    await createTask(page, { title: "Почта" });
    await page.goto("/");
    await openChoice(page, mode);
    const tree = projectTree(page);
    await expect(button(tree, "Без проекта")).toHaveAttribute("aria-expanded", "false");
    await expect(button(tree, rowName(mode, "Почта"))).toBeHidden();
    await expect(group(pickerRegion(page), "Недавние")).toBeHidden();
    await expect(textOf(pickerRegion(page), "Недавние")).toBeHidden();
    await taskSearch(page).press("ArrowDown");
    await taskSearch(page).press("Enter");
    await expect(pickerRegion(page)).toBeVisible();
    expect(await activeTimers(page)).toEqual([]);
  });
}

async function createHistory(page: Page): Promise<void> {
  for (const [index, title] of TITLES.entries()) {
    const task = await createTask(page, { title });
    const hour = String(12 - index).padStart(2, "0");
    const end = title === "Бюджет" ? "07:30" : `${hour}:10`;
    await addLocalSession(page, ZONE, task.id, { start: `${hour}:00`, end });
    if (index === 0) {
      await pinTask(page, task.id);
      await addLocalSession(page, ZONE, task.id, { start: "10:15", end: "10:30" });
    }
  }
}

async function expectRecent(page: Page, mode: Mode, count: number): Promise<void> {
  const recent = group(pickerRegion(page), "Недавние");
  if (count === 0) {
    await expect(recent).toBeHidden();
    await expect(textOf(pickerRegion(page), "Недавние")).toBeHidden();
    await expect(button(pickerRegion(page), rowName(mode, "Бег"))).toBeHidden();
    return;
  }
  const rows = recent.getByRole("button", {
    name: /^(Запустить таймер|Выбрать задачу|Уже идёт): /,
  });
  await expect(rows).toHaveCount(count);
  for (const [index, title] of TITLES.slice(0, count).entries()) {
    await expect(rows.nth(index)).toHaveAccessibleName(rowName(mode, title));
  }
}

async function expectHistory(page: Page, count: number): Promise<void> {
  for (const mode of MODES) {
    await openChoice(page, mode, "Японский");
    await expectRecent(page, mode, count);
    await expect(
      button(group(pickerRegion(page), "Закреплённые"), rowName(mode, "Японский")),
    ).toBeVisible();
    if (count === 0 || count === 10) {
      await button(projectTree(page), "Без проекта").click();
      await expect(button(projectTree(page), rowName(mode, "Анкета"))).toBeVisible();
      await taskSearch(page).fill("Смета");
      await expect(button(foundTasks(page), rowName(mode, "Смета"))).toBeVisible();
    }
    await closeChoice(page, mode);
  }
}

test("10. обе панели показывают десять разных последних задач, пропуская архив до ограничения списка", async ({
  page,
}) => {
  test.slow();
  await createHistory(page);
  const archived = await createTask(page, { title: "Старая задача" });
  await addLocalSession(page, ZONE, archived.id, { start: "12:20", end: "12:30" });
  await archiveTask(page, archived.id);
  const old = await createProject(page, { name: "Архивный" });
  const inactive = await createTask(page, { title: "Из архива", projectId: old.id });
  await addLocalSession(page, ZONE, inactive.id, { start: "12:40", end: "12:50" });
  await archiveProject(page, old.id);
  await createTask(page, { title: "Без сессий" });
  await page.goto("/");

  await expectHistory(page, 10);
});

function recentOptions(page: Page): Locator {
  return group(page, "Количество недавних задач");
}

test("12. новый лимит действует сразу в обеих панелях, скрытие не стирает историю", async ({
  page,
}) => {
  test.slow();
  await createHistory(page);
  await page.goto("/");
  for (const limit of [5, 15, 0, 10]) {
    await goToSection(page, "Настройки");
    const label = limit === 0 ? "Не показывать" : String(limit);
    await chooseRadio(recentOptions(page), label);
    await expect.poll(() => currentUser(page)).toMatchObject({ recentTasksLimit: limit });
    if (limit === 15) {
      await page.reload();
      await expect(
        recentOptions(page).getByRole("radio", { name: label, exact: true }),
      ).toBeChecked();
    }
    await link(page.getByRole("banner"), "SimpleTimeTracker").click();
    await expectHistory(page, Math.min(limit, TITLES.length));
  }
});
