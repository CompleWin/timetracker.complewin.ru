import { expect, test, type Locator, type Page } from "@playwright/test";
import { setTimeZone } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { expectNoHorizontalScroll, PHONE_VIEWPORT } from "./helpers/layout.ts";
import { MOSCOW_TIME_ZONE } from "./helpers/moscow-time.ts";
import { periodField, periodTime } from "./helpers/period.ts";
import { boxOf } from "./helpers/picker-size.ts";
import { button, dialog, focusWithKeyboard, group, region, textOf } from "./helpers/ui.ts";

const START = "Начало";
const END = "Конец";
const PREVIOUS = "Предыдущий месяц";
const NEXT = "Следующий месяц";
const MINUS = "−5 мин";
const PLUS = "+5 мин";
const NOW = "Сейчас";
const DONE = "Готово";
const DESKTOP = { width: 1440, height: 900 };
const SERVER_NOW = "2026-01-14T21:37:05.000Z";

type Boundary = typeof START | typeof END;

test.use({ timezoneId: "America/Los_Angeles", serviceWorkers: "block" });

test.beforeEach(async ({ page, locale }) => {
  const english = locale === "en-US";
  await loginAs(page, { locale: english ? "en" : "ru" });
  await setTimeZone(page, MOSCOW_TIME_ZONE);
  await page.route("**/api/**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "x-server-now": SERVER_NOW },
    });
  });
  await page.goto("/");
  await button(page, english ? "Add manually" : "Добавить вручную").click();
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

function trigger(page: Page): Locator {
  return periodField(page.getByRole("dialog"));
}

function dateButton(page: Page, name: Boundary): Locator {
  return group(page, name).getByRole("button");
}

function time(page: Page, name: Boundary): Locator {
  return periodTime(page.getByRole("dialog"), name);
}

function day(page: Page, name: string): Locator {
  return button(region(page, "Календарь"), name);
}

async function expectActive(page: Page, name: Boundary): Promise<void> {
  await expect(dateButton(page, name)).toHaveAttribute("aria-pressed", "true");
  await expect(dateButton(page, name === START ? END : START)).toHaveAttribute(
    "aria-pressed",
    "false",
  );
}

async function expectNoKeyboard(page: Page): Promise<void> {
  await expect(
    page.locator("input:focus, textarea:focus, [contenteditable=true]:focus"),
  ).toHaveCount(0);
}

for (const viewport of [DESKTOP, PHONE_VIEWPORT]) {
  test.describe(`Английский период на ширине ${viewport.width} px`, () => {
    test.use({ viewport, locale: "en-US" });

    test("12. календарь и время на английском учитывают московскую дату профиля", async ({
      page,
    }) => {
      const form = page.getByRole("dialog");
      const field = form.getByRole("button", { name: /^Date and time/ });
      await field.press("Enter");
      await expect(textOf(form, "January 2026")).toBeVisible();
      await expect(button(form, "Thursday, January 15")).toHaveAttribute("aria-current", "date");
      const start = group(form, "Start").getByRole("textbox", { name: "Start" });
      const end = group(form, "End").getByRole("textbox", { name: "End" });
      await expect(start).toHaveAttribute("placeholder", "HH:MM");
      await expect(end).toHaveAttribute("placeholder", "HH:MM");
      await expectNoHorizontalScroll(page);
      await start.fill("00:15");
      await group(form, "End").getByRole("button").click();
      await button(form, "Now").click();
      await expect(end).toHaveValue("00:37");
      await expect(group(form, "End").getByRole("button")).toHaveText("Jan 15, 2026");
      await button(form, "Done").click();
      await expect(field).toContainText("00:15");
      await expect(field).toContainText("00:37");
    });
  });

  test.describe(`Период на ширине ${viewport.width} px`, () => {
    test.use({ viewport });

    test("4. клик по каждой половине поля открывает одну панель с нужной активной колонкой без клавиатуры", async ({
      page,
    }) => {
      const field = trigger(page);
      await expect(field).toBeVisible();
      await expect(region(page, "Календарь")).toBeHidden();
      await expectNoKeyboard(page);
      await expect(
        dialog(page, "Новая сессия").locator(
          'input[type="date"], input[type="datetime-local"], input[type="time"]',
        ),
      ).toHaveCount(0);
      for (const name of [START, END] as const) {
        const { width, height } = await boxOf(field);
        await field.click({
          position: { x: width * (name === START ? 0.25 : 0.75), y: height / 2 },
        });
        await expect(region(page, "Календарь")).toBeVisible();
        await expectActive(page, name);
        await expectNoKeyboard(page);
        await expect(time(page, START)).toBeVisible();
        await expect(time(page, END)).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(field).toBeFocused();
      }
    });

    test("13. календарь и колонки помещаются без горизонтальной прокрутки, на телефоне цели от 44 px", async ({
      page,
    }) => {
      const field = await boxOf(trigger(page));
      await trigger(page).press("Enter");
      const calendar = region(page, "Календарь");
      await expect(calendar).toBeVisible();
      await expectNoHorizontalScroll(page);
      for (const panel of [calendar, page.getByRole("dialog")]) {
        await expect
          .poll(() => panel.evaluate((element) => element.scrollWidth - element.clientWidth))
          .toBe(0);
      }
      const start = await boxOf(group(page, START));
      const end = await boxOf(group(page, END));
      expect(start.x + start.width).toBeLessThanOrEqual(end.x);
      expect(Math.abs(start.y - end.y)).toBeLessThan(2);
      if (viewport === DESKTOP) {
        expect((await boxOf(calendar)).x).toBeGreaterThanOrEqual(field.x + field.width);
      } else {
        await expect(trigger(page)).toBeHidden();
        for (const target of [
          day(page, "четверг, 15 января"),
          day(page, "пятница, 16 января"),
          button(page, PREVIOUS),
          button(page, NEXT),
          dateButton(page, START),
          dateButton(page, END),
          time(page, START),
          time(page, END),
          ...[MINUS, PLUS, NOW, DONE].map((name) => button(page, name)),
        ]) {
          const box = await boxOf(target);
          expect(box.width).toBeGreaterThanOrEqual(44);
          expect(box.height).toBeGreaterThanOrEqual(44);
        }
        const disabled = await boxOf(button(page, PLUS));
        await time(page, START).fill("00:05");
        await expect(button(page, PLUS)).toBeEnabled();
        const enabled = await boxOf(button(page, PLUS));
        expect(enabled).toMatchObject({ width: disabled.width, height: disabled.height });
      }
      for (const name of [START, END] as const) {
        await expect(textOf(group(page, name), name)).toBeVisible();
        await expect(time(page, name)).toHaveAttribute("inputmode", "numeric");
        await dateButton(page, name).click();
        await expectNoKeyboard(page);
        await time(page, name).click();
        await expect(time(page, name)).toBeFocused();
      }
    });
  });
}

test("5. выбор начала переносит обе даты, затем можно разнести границы и менять их независимо", async ({
  page,
}) => {
  await trigger(page).press("Enter");
  await time(page, START).fill("09:13");
  await time(page, END).fill("10:27");
  await dateButton(page, START).click();
  await button(page, PREVIOUS).click();
  await day(page, "среда, 24 декабря").click();
  await expectActive(page, END);
  await expect(textOf(page, "1 ч 14 мин")).toBeVisible();
  await day(page, "пятница, 26 декабря").click();
  const first = day(page, "среда, 24 декабря");
  const last = day(page, "пятница, 26 декабря");
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(last).toHaveAttribute("aria-pressed", "true");
  const background = (target: Locator) =>
    target.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(await background(day(page, "четверг, 25 декабря"))).not.toBe(
    await background(day(page, "вторник, 23 декабря")),
  );

  await dateButton(page, START).click();
  await button(page, PREVIOUS).click();
  await day(page, "воскресенье, 30 ноября").click();
  await dateButton(page, END).click();
  await expect(textOf(page, "Декабрь 2025")).toBeVisible();
  await expect(last).toHaveAttribute("aria-pressed", "true");
  await day(page, "понедельник, 1 декабря").click();
  await dateButton(page, START).click();
  await expect(textOf(page, "Ноябрь 2025")).toBeVisible();
  await expect(day(page, "воскресенье, 30 ноября")).toHaveAttribute("aria-pressed", "true");
  await expect(time(page, START)).toHaveValue("09:13");
  await expect(time(page, END)).toHaveValue("10:27");
});

test("6. шаг пять минут сохраняет остаток минут и переносит через полночь только активную дату", async ({
  page,
}) => {
  await trigger(page).press("Enter");
  await expect(button(page, MINUS)).toBeDisabled();
  await expect(button(page, PLUS)).toBeDisabled();
  await day(page, "понедельник, 12 января").click();
  await time(page, START).fill("00:03");
  await button(page, MINUS).click();
  await expect(time(page, START)).toHaveValue("23:58");
  await expect(day(page, "воскресенье, 11 января")).toHaveAttribute("aria-pressed", "true");
  await expect(day(page, "понедельник, 12 января")).toHaveAttribute("aria-pressed", "true");
  await time(page, END).fill("00:07");
  await expect(textOf(page, "9 мин")).toBeVisible();
  await button(page, PLUS).click();
  await expect(time(page, END)).toHaveValue("00:12");
  await expect(time(page, START)).toHaveValue("23:58");
  await expect(textOf(page, "14 мин")).toBeVisible();
  await time(page, END).fill("23:58");
  await button(page, PLUS).click();
  await expect(time(page, END)).toHaveValue("00:03");
  await expect(day(page, "вторник, 13 января")).toHaveAttribute("aria-pressed", "true");
});

test("6. «Сейчас» меняет только активную границу по часам сервера в поясе профиля", async ({
  page,
}) => {
  await trigger(page).press("Enter");
  await day(page, "среда, 14 января").click();
  await time(page, START).fill("23:30");
  await dateButton(page, END).click();
  await button(page, NOW).click();
  await expect(time(page, END)).toHaveValue("00:37");
  await expect(time(page, START)).toHaveValue("23:30");
  await expect(textOf(page, "1 ч 7 мин")).toBeVisible();
  await expect(day(page, "четверг, 15 января")).toHaveAttribute("aria-pressed", "true");
});

test("10. часы от 24 и минуты от 60 не подтверждаются, исправление сохраняет начало", async ({
  page,
}) => {
  await trigger(page).press("Enter");
  await day(page, "понедельник, 12 января").click();
  await time(page, START).fill("08:15");
  for (const invalid of ["24:00", "09:60"]) {
    await time(page, END).fill(invalid);
    await expect(button(page, DONE)).toBeDisabled();
    await time(page, END).fill("09:00");
    await expect(time(page, START)).toHaveValue("08:15");
    await expect(button(page, DONE)).toBeEnabled();
  }
});

test("12. в периоде неделя начинается с понедельника, листание сохраняет выбор, будущее недоступно", async ({
  page,
}) => {
  await trigger(page).press("Enter");
  const today = day(page, "четверг, 15 января");
  await expect(today).toHaveAttribute("aria-current", "date");
  await expect(today).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, NEXT)).toBeDisabled();
  await expect(day(page, "пятница, 16 января")).toBeDisabled();
  const monday = await boxOf(day(page, "понедельник, 5 января"));
  const sunday = await boxOf(day(page, "воскресенье, 11 января"));
  expect(monday.x).toBeLessThan(sunday.x);
  expect(monday.y).toBe(sunday.y);
  await button(page, PREVIOUS).click();
  await expect(textOf(page, "Декабрь 2025")).toBeVisible();
  await button(page, NEXT).click();
  await expect(today).toHaveAttribute("aria-pressed", "true");
  await expectActive(page, START);
});

test("13. с клавиатуры можно открыть панель, выбрать границу, месяц, день, ввести время, применить и отменить", async ({
  page,
}) => {
  const field = trigger(page);
  await focusWithKeyboard(page, field);
  await page.keyboard.press("Space");
  await expectActive(page, START);
  await focusWithKeyboard(page, button(page, PREVIOUS));
  await page.keyboard.press("Enter");
  await day(page, "среда, 24 декабря").press("Enter");
  await focusWithKeyboard(page, dateButton(page, START));
  await page.keyboard.press("Space");
  await expectActive(page, START);
  for (const [name, value] of [
    [START, "0913"],
    [END, "1027"],
  ] as const) {
    await focusWithKeyboard(page, time(page, name));
    await page.keyboard.type(value);
  }
  await focusWithKeyboard(page, button(page, DONE));
  await page.keyboard.press("Enter");
  await expect(field).toBeFocused();
  await expect(field).toContainText("09:13");
  await expect(field).toContainText("10:27");
  await page.keyboard.press("Enter");
  await expectActive(page, START);
  await page.keyboard.press("Escape");
  await expect(field).toBeFocused();
});
