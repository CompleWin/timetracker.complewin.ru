import { expect, test, type Page } from "@playwright/test";
import { activeTimers, createTask, taskSessions } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { collectConsoleErrors } from "./helpers/console.ts";
import { expectNoHorizontalScroll } from "./helpers/layout.ts";
import {
  foundTasks,
  openPicker,
  pickerTrigger,
  projectTree,
  searchTasks,
  startTimerButton,
  taskSearch,
} from "./helpers/picker.ts";
import {
  bottomEdge,
  boxOf,
  dragHandleBy,
  dragHandleTo,
  expectBox,
  expectPanelSize,
  expectPx,
  expectStoredSize,
  handleCenter,
  isInside,
  listHeight,
  panelSize,
  panelWidth,
  pickerRegion,
  rawPickerSize,
  resizeHandle,
  scrollHandleIntoView,
  storedPickerSize,
  storePickerSize,
  type Size,
} from "./helpers/picker-size.ts";
import { button, island } from "./helpers/ui.ts";

const DESKTOP = { width: 1280, height: 800 };
const NARROW_DESKTOP = { width: 1024, height: 800 };
const PHONE = { width: 390, height: 800 };

const PANEL_WIDTH = 860;
const MIN_LIST_HEIGHT = 400;
const DEFAULT_LIST_HEIGHT = 600;
const KEY_STEP = 40;

const MANY_TASKS = 30;
const FEW_TASKS = 3;
const NO_TASKS = 0;
const TASK_ROW = /^Запустить таймер: Задача /;

test.use({ viewport: DESKTOP });

test.beforeEach(async ({ page }) => {
  await loginAs(page);
});

async function createTasks(page: Page, count: number): Promise<void> {
  const titles = Array.from({ length: count }, (_, index) => `Задача ${index + 1}`);
  await Promise.all(titles.map((title) => createTask(page, { title })));
}

async function openPickerWithRows(page: Page, taskCount: number): Promise<void> {
  await openPicker(page);
  if (taskCount > 0) await button(projectTree(page), "Без проекта").click();
  await expect(pickerRegion(page).getByRole("button", { name: TASK_ROW })).toHaveCount(taskCount);
}

async function expectLongList(page: Page, height: number): Promise<void> {
  await expectPx(() => panelWidth(page), PANEL_WIDTH);
  await expectPx(() => listHeight(page), height);
}

async function openDefaultPanel(page: Page, taskCount: number): Promise<Size> {
  await createTasks(page, taskCount);
  await page.goto("/");
  await openPickerWithRows(page, taskCount);
  await expectPx(() => panelWidth(page), PANEL_WIDTH);
  return panelSize(page);
}

async function openPanelWithManyTasks(page: Page): Promise<void> {
  test.slow();
  await openDefaultPanel(page, MANY_TASKS);
  await expectLongList(page, DEFAULT_LIST_HEIGHT);
}

async function expectPanelOpen(page: Page): Promise<void> {
  await expect(pickerRegion(page)).toBeVisible();
  await expect(pickerTrigger(page)).toBeHidden();
  await expect(button(page, "Добавить вручную")).toBeHidden();
}

async function expectNoSavedSize(page: Page): Promise<void> {
  await expect.poll(() => rawPickerSize(page)).toBeNull();
}

test("5. у ручки есть имя, title, описание и курсор для изменения высоты", async ({ page }) => {
  await page.goto("/");

  await openPicker(page);

  await expectPx(() => panelWidth(page), PANEL_WIDTH);
  const handle = resizeHandle(page);
  await expect(handle).toBeVisible();
  await expect(handle).toHaveAttribute("title", "Изменить размер панели");
  await expect(handle).toHaveCSS("cursor", "ns-resize");
  await expect(handle).toHaveAccessibleDescription(
    "Стрелки вверх и вниз меняют высоту, Home возвращает исходную высоту",
  );

  await page.setViewportSize(NARROW_DESKTOP);

  await expectPx(() => panelWidth(page), PANEL_WIDTH);
  await page.setViewportSize({ width: 768, height: 800 });
  await expect(handle).toBeVisible();
  await expect(button(pickerRegion(page), "Отмена")).toBeHidden();
  await page.setViewportSize({ width: 767, height: 800 });
  await expect(handle).toBeHidden();
  await expectBox(pickerRegion(page), { x: 0, y: 0, width: 767, height: 800 });
  await expect(button(pickerRegion(page), "Отмена")).toBeVisible();
});

test.describe("перетаскивание ручки", () => {
  test("4. сдвиг на 150 px влево и 120 px вверх сохраняет только высоту списка 480 px", async ({
    page,
  }) => {
    await openPanelWithManyTasks(page);

    await dragHandleBy(page, { x: -150, y: -120 });

    await expectLongList(page, 480);
    await expectStoredSize(page, { listHeight: 480 });

    await page.reload();
    await openPickerWithRows(page, MANY_TASKS);

    await expectLongList(page, 480);
    await dragHandleBy(page, { x: -150, y: 0 });
    await expectLongList(page, 480);
    await resizeHandle(page).focus();
    for (const key of ["ArrowLeft", "ArrowRight"]) {
      await page.keyboard.press(key);
      await expectLongList(page, 480);
      await expectStoredSize(page, { listHeight: 480 });
    }
  });

  test("4. при перетаскивании за границы окна список ограничен текущей высотой окна", async ({
    page,
  }) => {
    await openPanelWithManyTasks(page);

    await dragHandleBy(page, { x: -2000, y: -2000 });

    await expectLongList(page, MIN_LIST_HEIGHT);

    await dragHandleBy(page, { x: 2000, y: 2000 });

    await expectLongList(page, DEFAULT_LIST_HEIGHT);

    await page.setViewportSize({ width: 1280, height: 683 });
    await expectLongList(page, Math.floor(683 * 0.75));
    await dragHandleBy(page, { x: 0, y: -2000 });
    await expectLongList(page, Math.floor(683 * 0.55));
  });

  test("4. три задачи: сдвиг на -100 px вверх высоту региона не меняет, записан список 500 px", async ({
    page,
  }) => {
    const defaults = await openDefaultPanel(page, FEW_TASKS);

    await dragHandleBy(page, { x: 0, y: -100 });

    await expectStoredSize(page, { listHeight: 500 });
    await expectPanelSize(page, defaults);
  });

  test("5. после уменьшения двойной клик по ручке возвращает размер по умолчанию и удаляет ключ", async ({
    page,
  }) => {
    await openPanelWithManyTasks(page);
    await dragHandleBy(page, { x: -100, y: -80 });
    await expectLongList(page, 520);
    await expectStoredSize(page, { listHeight: 520 });

    await resizeHandle(page).dblclick();

    await expectLongList(page, DEFAULT_LIST_HEIGHT);
    await expectNoSavedSize(page);
    expect(await activeTimers(page)).toEqual([]);
  });

  test("4. если отпустить ручку над хронологией при пустом списке, панель остаётся открытой", async ({
    page,
  }) => {
    const defaults = await openDefaultPanel(page, NO_TASKS);
    await scrollHandleIntoView(page);
    const timeline = await boxOf(island(page, "Хронология"));
    const panelBottom = await bottomEdge(pickerRegion(page));
    const start = await handleCenter(page);
    const target = { x: start.x - 100, y: start.y + 300 };
    expect(target.y).toBeGreaterThan(panelBottom);
    expect(target.y).toBeLessThan(DESKTOP.height);
    expect(isInside(target, timeline)).toBe(true);

    await dragHandleTo(page, target);

    await expectPanelOpen(page);
    await expectPanelSize(page, defaults);
  });
});

test.describe("клавиатура на ручке", () => {
  test("5. стрелки меняют высоту на 40 px в пределах 400 и 600 px, Home сбрасывает высоту", async ({
    page,
  }) => {
    await openPanelWithManyTasks(page);
    await resizeHandle(page).focus();

    for (const key of ["ArrowLeft", "ArrowRight"]) {
      await page.keyboard.press(key);
      await expectLongList(page, DEFAULT_LIST_HEIGHT);
      await expectNoSavedSize(page);
    }
    for (let height = DEFAULT_LIST_HEIGHT; height >= MIN_LIST_HEIGHT; height -= KEY_STEP) {
      await page.keyboard.press("ArrowUp");
      await expectLongList(page, Math.max(height - KEY_STEP, MIN_LIST_HEIGHT));
    }
    for (let height = MIN_LIST_HEIGHT; height <= DEFAULT_LIST_HEIGHT; height += KEY_STEP) {
      await page.keyboard.press("ArrowDown");
      await expectLongList(page, Math.min(height + KEY_STEP, DEFAULT_LIST_HEIGHT));
    }

    await page.keyboard.press("ArrowUp");
    await expectStoredSize(page, { listHeight: DEFAULT_LIST_HEIGHT - KEY_STEP });

    await page.keyboard.press("Home");
    await expectLongList(page, DEFAULT_LIST_HEIGHT);
    await expectNoSavedSize(page);
    expect(await activeTimers(page)).toEqual([]);
  });

  test("5. при поиске «Отчёт» Enter и стрелка вниз на ручке не запускают таймер подсвеченной задачи «Отчёт», панель открыта, новой сессии нет", async ({
    page,
  }) => {
    const report = await createTask(page, { title: "Отчёт" });
    await page.goto("/");
    await searchTasks(page, "Отчёт");
    await expect(startTimerButton(foundTasks(page), "Отчёт")).toBeVisible();
    await resizeHandle(page).focus();

    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");

    await expectPanelOpen(page);
    expect(await taskSessions(page, report.id)).toEqual([]);
    expect(await activeTimers(page)).toEqual([]);
  });
});

test.describe("сохранённый размер и размер окна", () => {
  test("6. старая ширина игнорируется, высота сохраняется при переходе на телефон и обратно", async ({
    page,
  }) => {
    test.slow();
    await createTasks(page, MANY_TASKS);
    await storePickerSize(page, '{"width":600,"listHeight":480}');
    await page.goto("/");
    await openPickerWithRows(page, MANY_TASKS);
    await expectLongList(page, 480);

    await page.setViewportSize(PHONE);
    await expectBox(pickerRegion(page), { x: 0, y: 0, ...PHONE });
    await expect(resizeHandle(page)).toBeHidden();
    await expectNoHorizontalScroll(page);
    await page.keyboard.press("Escape");
    await expect(pickerTrigger(page)).toBeFocused();
    await openPicker(page);
    await expectPanelOpen(page);
    await expect(taskSearch(page)).toHaveCount(1);
    await expect(taskSearch(page)).toBeFocused();
    await expectBox(pickerRegion(page), { x: 0, y: 0, ...PHONE });
    await expect(resizeHandle(page)).toBeHidden();
    await button(projectTree(page), "Без проекта").click();
    await expectNoHorizontalScroll(page);
    expect(await storedPickerSize(page)).toMatchObject({ listHeight: 480 });

    await page.setViewportSize(DESKTOP);

    await expectPanelOpen(page);
    await expectLongList(page, 480);
    await expect(resizeHandle(page)).toBeVisible();
  });

  test("6. высота из старых настроек ограничена с обеих сторон, ширина не влияет на её чтение", async ({
    page,
  }) => {
    test.slow();
    await createTasks(page, MANY_TASKS);
    for (const [saved, height] of [
      [5000, 600],
      [1, 400],
      [500, 500],
    ] as const) {
      await storePickerSize(page, JSON.stringify({ width: -1, listHeight: saved }));
      await page.goto("/");
      await openPickerWithRows(page, MANY_TASKS);
      await expectLongList(page, height);
    }
  });

  test("6. повреждённые настройки и неверный listHeight дают исходную высоту без ошибок в консоли", async ({
    page,
  }) => {
    const consoleErrors = collectConsoleErrors(page);
    await openPanelWithManyTasks(page);

    for (const broken of [
      "abc",
      "{}",
      '{"listHeight":-1}',
      '{"listHeight":0}',
      '{"listHeight":450.5}',
      '{"listHeight":"500"}',
    ]) {
      await storePickerSize(page, broken);
      await page.reload();
      await openPickerWithRows(page, MANY_TASKS);

      await expectLongList(page, DEFAULT_LIST_HEIGHT);
    }
    expect(consoleErrors).toEqual([]);
  });
});
