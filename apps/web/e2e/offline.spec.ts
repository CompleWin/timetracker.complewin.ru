import { expect, test, type Locator, type Page } from "@playwright/test";
import { openAccountMenu } from "./helpers/account-menu.ts";
import { addLocalSession, afternoonZone, localInput, loginInZone } from "./helpers/afternoon.ts";
import { createProject, createTask, startTimer } from "./helpers/api.ts";
import { queueBanner, STATUS_OFFLINE_EMPTY } from "./helpers/offline-queue.ts";
import {
  openPicker,
  pickerTrigger,
  projectTree,
  stopTimerButton,
  taskSearch,
} from "./helpers/picker.ts";
import {
  isControlledByServiceWorker,
  reloadOnceServiceWorkerIsActive,
  SERVICE_WORKER_TEST_TIMEOUT_MS,
} from "./helpers/service-worker.ts";
import { openTaskPage } from "./helpers/task-page.ts";
import { fillGapButton, sessionBlock } from "./helpers/timeline.ts";
import { button, dialog, field, group, runningNow, textOf } from "./helpers/ui.ts";
import { urlMatching } from "./helpers/url.ts";

type ButtonState = { enabled: boolean };

const ZONE = afternoonZone();
const TITLE = "Anki";
const RECONNECT_TIMEOUT_MS = 10_000;
const CONNECTED_NOTION = {
  connection: {
    workspaceId: "5c1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6",
    workspaceName: "Acme Workspace",
    workspaceIcon: null,
    status: "ok",
    databases: [
      {
        id: "00000000-0000-4000-8000-000000000010",
        dataSourceId: "00000000-0000-4000-8000-000000000011",
        databaseId: "00000000-0000-4000-8000-000000000012",
        title: "Задачи",
        projectMode: "own",
        projectProperty: null,
        statusProperty: null,
        skippedStatusIds: [],
        blockPosition: "end",
        timeProperties: true,
        timeFields: {},
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
  },
};

test.use({ timezoneId: ZONE.timezoneId });

function offlineBanner(page: Page): Locator {
  return queueBanner(page, STATUS_OFFLINE_EMPTY);
}

async function openHomeUnderServiceWorker(page: Page): Promise<void> {
  await page.goto("/");
  await reloadOnceServiceWorkerIsActive(page);
  expect(await isControlledByServiceWorker(page)).toBe(true);
}

function countPageLoads(page: Page): () => number {
  let loads = 0;
  page.on("load", () => {
    loads += 1;
  });
  return () => loads;
}

async function openHomeWithTimerAndGap(page: Page): Promise<void> {
  const task = await createTask(page, { title: TITLE });
  await addLocalSession(page, ZONE, task.id, { start: "09:00", end: "09:30" });
  await addLocalSession(page, ZONE, task.id, { start: "10:15", end: "10:45" });
  await startTimer(page, task.id);
  await page.goto("/");
  await expect(textOf(runningNow(page), TITLE)).toBeVisible();
}

async function expectButtons(buttons: Locator[], state: ButtonState): Promise<void> {
  for (const target of buttons) {
    await expect(target).toBeEnabled(state);
  }
}

test.beforeEach(async ({ page }) => {
  await loginInZone(page, ZONE);
});

test("1. без сети видна плашка пустой очереди, доступны выбор задачи, остановка, ручной ввод и заполнение пропуска, скрытие пропуска недоступно", async ({
  page,
  context,
}) => {
  await openHomeWithTimerAndGap(page);
  const gap = fillGapButton(page, "09:30–10:15");
  const hideGap = button(page, "Скрыть пропуск 09:30–10:15");
  const availableOffline = [
    pickerTrigger(page),
    stopTimerButton(runningNow(page), TITLE),
    button(page, "Добавить вручную"),
    button(page, "Сессия"),
    gap,
  ];
  await expectButtons([...availableOffline, hideGap], { enabled: true });
  await expect(offlineBanner(page)).toBeHidden();

  await context.setOffline(true);

  await expect(offlineBanner(page)).toBeVisible();
  await expect(offlineBanner(page)).toHaveText(STATUS_OFFLINE_EMPTY);
  await expectButtons(availableOffline, { enabled: true });
  await expect(hideGap).toBeDisabled();

  await gap.click();
  const form = dialog(page, "Новая сессия");
  await expect(form).toBeVisible();
  await expect(field(form, "Начало")).toHaveValue(localInput(ZONE, "09:30"));
  await expect(field(form, "Конец")).toHaveValue(localInput(ZONE, "10:15"));
  await button(form, "Закрыть").click();
  await expect(form).toBeHidden();

  await context.setOffline(false);

  await expect(offlineBanner(page)).toBeHidden();
  await expectButtons([...availableOffline, hideGap], { enabled: true });
});

test("1. без сети в панели выбора выключены «Создать», закрепление и действия с проектами, скрыты «Создать «…»» и «Добавить из Notion»; удаление сессии и действия на странице задачи выключены", async ({
  page,
  context,
}) => {
  let online = true;
  await page.route(urlMatching("/api/notion/connection"), async (route) => {
    if (!online) {
      await route.abort("internetdisconnected");
      return;
    }
    await route.fulfill({
      status: 200,
      headers: { "x-server-now": new Date().toISOString() },
      json: CONNECTED_NOTION,
    });
  });

  const project = await createProject(page, { name: "Спорт" });
  const task = await createTask(page, { title: TITLE, projectId: project.id });
  await addLocalSession(page, ZONE, task.id, { start: "09:00", end: "09:30" });
  await page.goto("/");

  await sessionBlock(page, TITLE, "09:00–09:30").click();
  const sessionDialog = dialog(page, "Сессия");
  await expect(button(sessionDialog, "Удалить")).toBeEnabled();
  await button(sessionDialog, "Закрыть").click();
  await expect(sessionDialog).toBeHidden();

  await openPicker(page);
  const createButton = button(page, "Создать");
  const addFromNotion = button(page, "Добавить из Notion");
  const pinAnki = button(group(page, "Недавние"), "Закрепить: Anki");
  const projectActions = button(projectTree(page), "Действия с проектом Спорт");
  await expectButtons([createButton, pinAnki, projectActions], { enabled: true });
  await expect(addFromNotion).toBeVisible();
  await taskSearch(page).fill("Новая офлайн");
  await expect(button(page, "Создать «Новая офлайн»")).toBeVisible();

  online = false;
  await context.setOffline(true);

  await expect(button(page, "Создать «Новая офлайн»")).toBeHidden();
  await taskSearch(page).fill("");
  await expectButtons([createButton, pinAnki, projectActions], { enabled: false });
  await expect(addFromNotion).toBeHidden();
  await page.keyboard.press("Escape");

  await sessionBlock(page, TITLE, "09:00–09:30").click();
  await expect(button(sessionDialog, "Удалить")).toBeDisabled();
  await button(sessionDialog, "Закрыть").click();
  await expect(sessionDialog).toBeHidden();

  await openPicker(page);
  await expectButtons([createButton, pinAnki, projectActions], { enabled: false });
  await expect(addFromNotion).toBeHidden();
  await taskSearch(page).fill("Новая офлайн");
  await expect(button(page, "Создать «Новая офлайн»")).toBeHidden();
  await taskSearch(page).fill("");
  await page.keyboard.press("Escape");

  online = true;
  await context.setOffline(false);

  await openPicker(page);
  await expectButtons([createButton, pinAnki, projectActions], { enabled: true });
  await expect(addFromNotion).toBeVisible();
  await page.keyboard.press("Escape");

  await page.route(urlMatching(`/api/tasks/${task.id}`), async (route) => {
    if (!online || route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const body = (await response.json()) as { task: Record<string, unknown> };
    await route.fulfill({
      response,
      json: {
        ...body,
        task: {
          ...body.task,
          notionPageUrl: "https://www.notion.so/00000000000040008000000000000001",
        },
      },
    });
  });

  await openTaskPage(page, task);
  const taskActions = [
    button(page, "Изменить задачу"),
    button(page, "В архив"),
    button(page, "Удалить задачу"),
    field(page, "Блок времени в Notion"),
  ];
  await expectButtons(taskActions, { enabled: true });

  online = false;
  await context.setOffline(true);
  await expectButtons(taskActions, { enabled: false });

  online = true;
  await context.setOffline(false);
  await expectButtons(taskActions, { enabled: true });
  await page.unrouteAll({ behavior: "wait" });
});

test("11. запуск без сети: перезагрузка главной оставляет адрес / с баннером «Нет соединения…», после setOffline(false) без перезагрузки за 10 секунд баннер исчезает, задача видна в «Сейчас идёт», в меню «Меню» есть «Выйти»", async ({
  page,
  context,
}) => {
  test.setTimeout(SERVICE_WORKER_TEST_TIMEOUT_MS);
  const task = await createTask(page, { title: TITLE });
  await startTimer(page, task.id);
  await openHomeUnderServiceWorker(page);
  await expect(textOf(runningNow(page), TITLE)).toBeVisible();

  await context.setOffline(true);
  await page.reload();

  await expect(offlineBanner(page)).toBeVisible();
  await expect(page).toHaveURL(urlMatching("/"));

  const pageLoads = countPageLoads(page);
  await context.setOffline(false);

  const withinReconnect = { timeout: RECONNECT_TIMEOUT_MS };
  await expect(offlineBanner(page)).toBeHidden(withinReconnect);
  await expect(textOf(runningNow(page), TITLE)).toBeVisible(withinReconnect);
  await openAccountMenu(page);
  await expect(button(page, "Выйти")).toBeVisible();
  await expect(page).toHaveURL(urlMatching("/"));
  expect(pageLoads()).toBe(0);
});
