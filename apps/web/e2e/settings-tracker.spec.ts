import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { currentUser } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { expectNoHorizontalScroll } from "./helpers/layout.ts";
import { STATUS_OFFLINE_EMPTY } from "./helpers/offline-queue.ts";
import { bottomEdge, boxOf } from "./helpers/picker-size.ts";
import { chooseRadio, expectInSection, group, heading, link, textOf } from "./helpers/ui.ts";

const OPTIONS = ["5", "10", "15", "20"];
const GAP_HINT = "Пустое время между сессиями от 20 минут, его можно заполнить в один клик";
const LABELS = {
  ru: {
    title: "Трекер",
    group: "Количество недавних задач",
    hide: "Не показывать",
    error: "Не удалось сохранить настройку. Попробуй ещё раз",
  },
  en: {
    title: "Tracker",
    group: "Number of recent tasks",
    hide: "Hide recent tasks",
    error: "Could not save this setting. Try again",
  },
};

test.use({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });

async function expectSelected(options: Locator, label: string): Promise<void> {
  const checked = options.getByRole("radio", { checked: true });
  await expect(checked).toHaveCount(1);
  await expect(checked).toHaveAccessibleName(label);
}

async function expectDisabled(options: Locator): Promise<void> {
  const radios = options.getByRole("radio");
  await expect(radios).toHaveCount(5);
  for (const radio of await radios.all()) await expect(radio).toBeDisabled();
}

async function holdSave(page: Page, options: Locator): Promise<Route> {
  let accept!: (route: Route) => void;
  const pending = new Promise<Route>((resolve) => {
    accept = resolve;
  });
  await page.route("**/api/me", async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && request.postDataJSON()?.recentTasksLimit === 5) {
      accept(route);
    } else await route.continue();
  });
  await textOf(options, "5").click();
  return pending;
}

for (const locale of ["ru", "en"] as const) {
  const labels = LABELS[locale];

  test(`11. ${labels.title}. Выбран только вариант 10, все пять вариантов помещаются на телефоне`, async ({
    page,
  }) => {
    await loginAs(page, { locale });
    await page.goto("/settings");
    await link(page, labels.title).click();
    await expect(heading(page, labels.title)).toBeInViewport();
    const options = group(page, labels.group);
    await expectInSection(page, labels.title, options);
    await expect(textOf(page, labels.group)).toBeVisible();
    if (locale === "ru") {
      const hint = textOf(page, GAP_HINT);
      expect((await boxOf(options)).y).toBeGreaterThanOrEqual((await bottomEdge(hint)) - 1);
    }
    await expectSelected(options, "10");
    const radios = options.getByRole("radio");
    await expect(radios).toHaveCount(5);
    for (const [index, label] of [...OPTIONS, labels.hide].entries()) {
      await expect(radios.nth(index)).toHaveAccessibleName(label);
      await expect(radios.nth(index)).toBeEnabled();
    }

    await page.setViewportSize({ width: 390, height: 800 });
    await options.scrollIntoViewIfNeeded();
    for (const label of [...OPTIONS, labels.hide]) {
      await expect(textOf(options, label)).toBeInViewport({ ratio: 1 });
    }
    await expectNoHorizontalScroll(page);
  });

  test(`13. ${labels.title}. При сохранении выбор недоступен, после отказа возвращается прежний лимит`, async ({
    page,
    context,
  }) => {
    await loginAs(page, { locale });
    await page.goto("/settings");
    const options = group(page, labels.group);
    await expectSelected(options, "10");
    const request = await holdSave(page, options);
    await expectDisabled(options);
    await request.fulfill({
      status: 500,
      json: { error: { code: "internal_error", message: "Save failed" } },
    });
    await page.unroute("**/api/me");

    const error = textOf(page, labels.error);
    await expect(error).toBeVisible();
    await expectSelected(options, "10");
    await expectInSection(page, labels.title, error);
    expect((await boxOf(error)).y).toBeGreaterThanOrEqual(
      (await bottomEdge(textOf(options, labels.hide))) - 1,
    );
    await chooseRadio(options, "5");
    await expect.poll(() => currentUser(page)).toMatchObject({ recentTasksLimit: 5 });
    await expect(error).toBeHidden();
    await expectSelected(options, "5");

    if (locale === "ru") {
      await context.setOffline(true);
      const offlineBanner = page.getByRole("status").filter({ hasText: STATUS_OFFLINE_EMPTY });
      await expect(offlineBanner).toBeVisible();
      await expect(offlineBanner).toHaveText(STATUS_OFFLINE_EMPTY);
      await expectDisabled(options);
      await expectSelected(options, "5");
      await context.setOffline(false);
      await expect(options.getByRole("radio").first()).toBeEnabled();
    }
  });
}
