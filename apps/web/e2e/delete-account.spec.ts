import { expect, test, type Locator, type Page } from "@playwright/test";
import { afternoonZone, loginInZone } from "./helpers/afternoon.ts";
import { createTask } from "./helpers/api.ts";
import { loginAs } from "./helpers/auth.ts";
import { RUSSIAN_HEADLINE } from "./helpers/landing.ts";
import {
  addManualSessionOnHome,
  expectPickerTasksLoaded,
  expectQueueBanner,
  STATUS_RETRY,
} from "./helpers/offline-queue.ts";
import { button, dialog, field, island, pageTitle, textOf } from "./helpers/ui.ts";
import { urlMatching } from "./helpers/url.ts";

const ZONE = afternoonZone();

test.use({ timezoneId: ZONE.timezoneId });

type DeletionTexts = {
  openButton: string;
  dialogTitle: string;
  confirmField: string;
  confirmButton: string;
  confirmWord: string;
  otherLanguageWord: string;
};

const russian: DeletionTexts = {
  openButton: "Удалить аккаунт",
  dialogTitle: "Удаление аккаунта",
  confirmField: "Напиши «удалить», чтобы подтвердить",
  confirmButton: "Удалить навсегда",
  confirmWord: "удалить",
  otherLanguageWord: "delete",
};

const english: DeletionTexts = {
  openButton: "Delete account",
  dialogTitle: "Delete account",
  confirmField: "Type “delete” to confirm",
  confirmButton: "Delete forever",
  confirmWord: "delete",
  otherLanguageWord: "удалить",
};

async function openDeletionDialog(page: Page, texts: DeletionTexts): Promise<Locator> {
  await page.goto("/settings");
  await button(page, texts.openButton).click();
  const deletion = dialog(page, texts.dialogTitle);
  await expect(deletion).toBeVisible();
  return deletion;
}

async function expectConfirmEnabledOnlyByWord(
  deletion: Locator,
  texts: DeletionTexts,
): Promise<void> {
  const confirm = button(deletion, texts.confirmButton);
  const confirmField = field(deletion, texts.confirmField);
  await expect(confirm).toBeDisabled();

  for (const wrongWord of [texts.confirmWord.slice(0, -1), texts.otherLanguageWord]) {
    await confirmField.fill(wrongWord);
    await expect(confirm).toBeDisabled();
  }

  await confirmField.fill(texts.confirmWord);
  await expect(confirm).toBeEnabled();
}

test("5. «Удалить навсегда» активна после ввода «удалить» и возвращает на гостевую главную", async ({
  page,
}) => {
  await loginAs(page);
  const deletion = await openDeletionDialog(page, russian);

  await expectConfirmEnabledOnlyByWord(deletion, russian);
  const telegramStarts: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/auth/telegram/start")
      telegramStarts.push(request.url());
  });
  await button(deletion, russian.confirmButton).click();

  await expect(page).toHaveURL(urlMatching("/"));
  await expect(pageTitle(page, RUSSIAN_HEADLINE)).toBeVisible();
  expect(telegramStarts).toHaveLength(0);
});

test("13. в английском интерфейсе «Delete forever» активна только после ввода delete", async ({
  page,
}) => {
  await loginAs(page, { locale: "en" });
  const deletion = await openDeletionDialog(page, english);

  await expectConfirmEnabledOnlyByWord(deletion, english);
});

test("12. удаление аккаунта очищает локальный снимок и очередь в IndexedDB", async ({
  page,
  context,
}) => {
  await loginInZone(page, ZONE);
  const task = await createTask(page, { title: "Anki" });
  await page.goto("/");
  await expectPickerTasksLoaded(page, task.title);
  await expect(textOf(island(page, "Сводка за сегодня"), "0 сессий")).toBeVisible();

  await context.setOffline(true);
  await addManualSessionOnHome(page, ZONE, {
    taskTitle: task.title,
    start: "09:00",
    end: "09:30",
    note: "Локальная запись",
  });

  await context.route("**/api/tasks/*/sessions", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 503,
        headers: { "x-server-now": new Date().toISOString(), "retry-after": "60" },
        json: { error: { code: "internal_error", message: "Service unavailable" } },
      });
      return;
    }
    await route.continue();
  });

  await context.setOffline(false);
  await expectQueueBanner(page, STATUS_RETRY);

  const deletion = await openDeletionDialog(page, russian);
  await field(deletion, russian.confirmField).fill(russian.confirmWord);
  await button(deletion, russian.confirmButton).click();

  await expect(page).toHaveURL(urlMatching("/"));
  await expect(pageTitle(page, RUSSIAN_HEADLINE)).toBeVisible();

  const stored = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("stt-offline", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const readCount = (name: string) =>
      new Promise<number>((resolve, reject) => {
        const tx = db.transaction(name, "readonly");
        const req = tx.objectStore(name).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const counts = {
      meta: await readCount("meta"),
      snapshots: await readCount("snapshots"),
      queue: await readCount("queue"),
    };
    db.close();
    return counts;
  });

  expect(stored).toEqual({ meta: 0, snapshots: 0, queue: 0 });
});
