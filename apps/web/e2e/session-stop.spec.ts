import { expect, test, type Page } from "@playwright/test";
import { createTask, getSession, setTimeZone, startTimer } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { editSessionById } from "./helpers/offline-queue.ts";
import { periodField, periodTime } from "./helpers/period.ts";
import { button, dialog, group } from "./helpers/ui.ts";

const SERVER_NOW = "2026-01-15T09:37:42.581Z";
const CLIENT_NOW = Date.parse("2026-01-15T10:00:00.000Z");

test.use({ timezoneId: "UTC", serviceWorkers: "block" });

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function openRunningEnd(page: Page, startedAt: string) {
  await loginAs(page);
  await setTimeZone(page, "UTC");
  const task = await createTask(page, { title: "Anki" });
  const session = await startTimer(page, task.id);
  await editSessionById(page, session.id, { startedAt });
  await page.clock.install({ time: CLIENT_NOW - 60_000 });
  await page.clock.pauseAt(CLIENT_NOW);
  await page.route("**/api/**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "x-server-now": SERVER_NOW },
    });
  });
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole("button", { name: /^Изменить сессию / }).click();
  const form = dialog(page, "Сессия");
  await periodField(form).press("Enter");
  await group(form, "Конец").getByRole("button").click();
  return { form, sessionId: session.id };
}

test("8. при повторном вводе времени остановки выбранная дата сохраняется", async ({ page }) => {
  const startedAt = "2026-01-14T23:30:00.000Z";
  const { form, sessionId } = await openRunningEnd(page, startedAt);
  const end = periodTime(form, "Конец");
  const column = group(form, "Конец");
  const done = button(form, "Готово");
  await button(form, "четверг, 15 января").click();
  await end.fill("01:00");
  await expect(column).toContainText("15.01.2026");
  await end.clear();
  await expect(end).toHaveValue("");
  await expect(column).toContainText("15.01.2026");
  await expect(done).toBeDisabled();
  await expect(button(form, "Очистить")).toBeVisible();
  await end.fill("01:15");
  await expect(column).toContainText("15.01.2026");
  await done.click();
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  await expect
    .poll(() => getSession(page, sessionId))
    .toMatchObject({ startedAt, endedAt: "2026-01-15T01:15:00.000Z" });
});

test("6. «Сейчас» позволяет остановить таймер в минуту старта и сохраняет точное время нажатия", async ({
  page,
}) => {
  const startedAt = "2026-01-15T09:37:12.345Z";
  const { form, sessionId } = await openRunningEnd(page, startedAt);
  await page.clock.runFor(200);
  const endedAt = new Date(Date.parse(SERVER_NOW) + 200).toISOString();
  await button(form, "Сейчас").click();
  await expect(periodTime(form, "Конец")).toHaveValue("09:37");
  const done = button(form, "Готово");
  await expect(done).toBeEnabled();
  await page.clock.runFor(5_000);
  await done.click();
  await button(form, "Сохранить").click();
  await expect(form).toBeHidden();
  await expect.poll(() => getSession(page, sessionId)).toMatchObject({ startedAt, endedAt });
});
