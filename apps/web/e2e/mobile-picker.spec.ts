import { expect, test, type Page } from "@playwright/test";
import { afternoonZone, loginInZone } from "./helpers/afternoon.ts";
import { activeTimers, createTask, pinTask, taskSessions } from "./helpers/api.ts";
import { PHONE_VIEWPORT } from "./helpers/layout.ts";
import { expectPeriod, setPeriod } from "./helpers/period.ts";
import {
  expectPickerClosed,
  foundTasks,
  openPicker,
  projectTree,
  startTimerButton,
  taskSearch,
} from "./helpers/picker.ts";
import { bottomEdge, boxOf, expectBox, pickerRegion } from "./helpers/picker-size.ts";
import { button, dialog, field, group, menuItem, textOf } from "./helpers/ui.ts";

const ZONE = afternoonZone();
const ABOVE_KEYBOARD = { x: 0, y: 76, width: PHONE_VIEWPORT.width, height: 360 };

test.use({ viewport: PHONE_VIEWPORT, timezoneId: ZONE.timezoneId });

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

async function showKeyboard(page: Page): Promise<void> {
  for (const [event, property, value] of [
    ["resize", "height", ABOVE_KEYBOARD.height],
    ["scroll", "offsetTop", ABOVE_KEYBOARD.y],
  ] as const) {
    await page.evaluate(
      ({ event, property, value }) => {
        const viewport = window.visualViewport;
        if (!viewport) throw new Error("Missing visual viewport");
        Object.defineProperty(viewport, property, { value, configurable: true });
        viewport.dispatchEvent(new Event(event));
      },
      { event, property, value },
    );
    await expectBox(pickerRegion(page), {
      ...ABOVE_KEYBOARD,
      y: event === "resize" ? 0 : ABOVE_KEYBOARD.y,
    });
  }
}

for (const mode of ["Главная", "Новая сессия"]) {
  test(`1. ${mode}. Поиск занимает экран над клавиатурой, прокручивается только список с закреплёнными`, async ({
    page,
  }) => {
    await Promise.all(
      Array.from({ length: 14 }, async (_, index) => {
        const task = await createTask(page, { title: `Проверка отчёта ${index}` });
        if (index < 4) await pinTask(page, task.id);
      }),
    );
    await page.goto("/");
    if (mode === "Главная") await openPicker(page);
    else {
      await button(page, "Добавить вручную").click();
      await button(dialog(page, mode), "Задача: Выбери задачу").click();
    }

    const panel = pickerRegion(page);
    const search = taskSearch(page);
    await expect(search).toBeFocused();
    await expectBox(panel, { x: 0, y: 0, ...PHONE_VIEWPORT });
    await showKeyboard(page);
    await expect(search).toBeFocused();
    await expect(textOf(panel, "выбор")).toBeHidden();
    await expect(panel.getByText(/^Esc\s*закрыть$/)).toBeHidden();
    const searchBox = await boxOf(search);
    const cancel = await boxOf(button(panel, "Отмена"));
    expect(searchBox.y).toBeGreaterThanOrEqual(ABOVE_KEYBOARD.y);
    expect(cancel.y + cancel.height / 2).toBeGreaterThan(searchBox.y);
    expect(cancel.y + cancel.height / 2).toBeLessThan(searchBox.y + searchBox.height);

    const pinned = group(panel, "Закреплённые");
    await expect(pinned).toBeInViewport();
    const project = button(projectTree(page), "Без проекта");
    await project.click();
    const rows = group(projectTree(page), "Без проекта").getByRole("button", {
      name: /^(Запустить таймер|Выбрать задачу): /,
    });
    await expect(rows).toHaveCount(14);
    await expect(rows.last()).not.toBeInViewport();
    await project.hover();
    await page.mouse.wheel(0, 2000);
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
    expect(await bottomEdge(rows.last())).toBeLessThanOrEqual(
      ABOVE_KEYBOARD.y + ABOVE_KEYBOARD.height,
    );
    await expect(pinned).not.toBeInViewport();
    await expectBox(search, searchBox);
    await expectBox(panel, ABOVE_KEYBOARD);
  });
}

test("2. Отмена закрывает поиск без запуска, при повторном открытии можно найти и запустить задачу", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Сводка" });
  await page.goto("/");
  await openPicker(page);
  await showKeyboard(page);
  await taskSearch(page).fill("свод");
  await button(pickerRegion(page), "Отмена").click();
  await expectPickerClosed(page);
  expect(await activeTimers(page)).toMatchObject([]);

  await openPicker(page);
  await taskSearch(page).fill("свод");
  await startTimerButton(foundTasks(page), task.title).click();
  await expectPickerClosed(page);
  await expect.poll(() => activeTimers(page)).toMatchObject([{ taskId: task.id }]);
  await openPicker(page);
  await button(pickerRegion(page), "Создать").click();
  await expect(menuItem(page, "Новая задача")).toBeVisible();
});

test("3. Отмена и выбор задачи возвращают в новую сессию с заполненными временем и заметкой", async ({
  page,
}) => {
  const task = await createTask(page, { title: "Сводка" });
  await page.goto("/");
  await button(page, "Добавить вручную").click();
  const form = dialog(page, "Новая сессия");
  await setPeriod(form, { start: "09:15", end: "10:30" });
  await field(form, "Заметка").fill("Сверил данные");

  for (const cancel of [true, false]) {
    await button(form, "Задача: Выбери задачу").click();
    await taskSearch(page).fill("свод");
    const result = button(foundTasks(page), "Выбрать задачу: Сводка");
    await expect(result).toBeVisible();
    if (cancel) await button(pickerRegion(page), "Отмена").click();
    else await result.click();
    await expect(pickerRegion(page)).toBeHidden();
    await expect(button(form, cancel ? "Задача: Выбери задачу" : "Задача: Сводка")).toBeVisible();
    await expectPeriod(form, "09:15", "10:30");
    await expect(field(form, "Заметка")).toHaveValue("Сверил данные");
    expect(await activeTimers(page)).toMatchObject([]);
    expect(await taskSessions(page, task.id)).toMatchObject([]);
  }

  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  await expect.poll(() => taskSessions(page, task.id)).toMatchObject([{ note: "Сверил данные" }]);
});
