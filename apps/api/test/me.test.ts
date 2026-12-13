import { describe, expect, it } from "vitest";
import { expectApiError, expectValidationError } from "./harness/assertions.ts";
import { api, type TestSession } from "./harness/index.ts";
import { replaySessionMergeMigration } from "./harness/schema-replay.ts";
import { currentUser, loginAs } from "./harness/session.ts";

async function russianUserSession(): Promise<TestSession> {
  const { session } = await loginAs({}, { headers: { "Accept-Language": "ru-RU" } });
  return session;
}

describe("PATCH /api/me", () => {
  it("15. timezone Europe/Moscow сохраняется", async () => {
    const { session } = await loginAs();
    const response = await api.patch("/api/me", { timezone: "Europe/Moscow" }, { as: session });

    expect(response).toMatchObject({ status: 200, body: { user: { timezone: "Europe/Moscow" } } });
    expect(await api.get("/api/me", { as: session })).toMatchObject({
      status: 200,
      body: { user: { timezone: "Europe/Moscow" } },
    });
  });

  it("15. timezone Mars/Base даёт 400 с полем timezone", async () => {
    const { session } = await loginAs();
    const response = await api.patch("/api/me", { timezone: "Mars/Base" }, { as: session });

    expectValidationError(response, ["timezone"]);
  });

  it.each([{}, { nickname: "ivan" }])(
    "15. тело %j без известных полей даёт 400 validation_error",
    async (body) => {
      const { session } = await loginAs();

      expectApiError(await api.patch("/api/me", body, { as: session }), "validation_error");
    },
  );

  it("19. locale en сохраняется", async () => {
    const session = await russianUserSession();
    const response = await api.patch("/api/me", { locale: "en" }, { as: session });

    expect(response).toMatchObject({ status: 200, body: { user: { locale: "en" } } });
    expect(await api.get("/api/me", { as: session })).toMatchObject({
      status: 200,
      body: { user: { locale: "en" } },
    });
  });

  it("19. locale de даёт 400 с полем locale", async () => {
    const session = await russianUserSession();
    const response = await api.patch("/api/me", { locale: "de" }, { as: session });

    expectValidationError(response, ["locale"]);
  });
});

describe("настройка showGaps", () => {
  it("1. у нового пользователя showGaps равен true", async () => {
    const { session } = await loginAs();

    expect(await currentUser(session)).toMatchObject({ showGaps: true });
  });

  it("2. showGaps сохраняется и читается в другой сессии", async () => {
    const first = await loginAs();
    const response = await api.patch("/api/me", { showGaps: false }, { as: first.session });
    const second = await loginAs();

    expect(response).toMatchObject({ status: 200, body: { user: { showGaps: false } } });
    expect(await currentUser(first.session)).toMatchObject({ showGaps: false });
    expect(await currentUser(second.session)).toMatchObject({ showGaps: false });
  });

  it("3. строка в showGaps даёт 400 с полем showGaps и не меняет настройку", async () => {
    const { session } = await loginAs();
    const response = await api.patch("/api/me", { showGaps: "no" }, { as: session });

    expectValidationError(response, ["showGaps"]);
    expect(await currentUser(session)).toMatchObject({ showGaps: true });
  });
});

describe("настройка recentTasksLimit", () => {
  it("14. новый профиль получает лимит 10", async () => {
    const { session } = await loginAs();
    expect(await currentUser(session)).toMatchObject({ recentTasksLimit: 10 });
  });

  it("14. после миграции существующий профиль получает лимит 10 и сохраняет свои настройки", async () => {
    const { session, user } = await loginAs();
    expect(await api.patch("/api/me", { showGaps: false }, { as: session })).toMatchObject({
      status: 200,
    });

    await replaySessionMergeMigration();

    expect(await currentUser(session)).toMatchObject({
      id: user.id,
      showGaps: false,
      recentTasksLimit: 10,
    });
  });

  it("14. другой сеанс видит каждый сохранённый лимит, а другой пользователь сохраняет свой", async () => {
    const { session } = await loginAs({ telegramId: 101 });
    const second = await loginAs({ telegramId: 101 });
    const other = await loginAs({ telegramId: 102 });

    for (const recentTasksLimit of [0, 5, 10, 15, 20]) {
      expect(await api.patch("/api/me", { recentTasksLimit }, { as: session })).toMatchObject({
        status: 200,
        body: { user: { recentTasksLimit } },
      });
      expect(await currentUser(second.session)).toMatchObject({ recentTasksLimit });
      expect(await currentUser(other.session)).toMatchObject({ recentTasksLimit: 10 });
    }

    expect(await api.patch("/api/me", { showGaps: false }, { as: session })).toMatchObject({
      status: 200,
      body: { user: { showGaps: false, recentTasksLimit: 20 } },
    });
    expect(await currentUser(second.session)).toMatchObject({
      showGaps: false,
      recentTasksLimit: 20,
    });
  });

  it.each(["10", 5.5, null, -5, 7])(
    "14. recentTasksLimit %j даёт 400 и не меняет профиль",
    async (recentTasksLimit) => {
      const { session } = await loginAs();
      expect(await api.patch("/api/me", { recentTasksLimit: 15 }, { as: session })).toMatchObject({
        status: 200,
      });

      const response = await api.patch(
        "/api/me",
        { recentTasksLimit, showGaps: false },
        { as: session },
      );

      expectValidationError(response, ["recentTasksLimit"]);
      expect(await currentUser(session)).toMatchObject({ recentTasksLimit: 15, showGaps: true });
    },
  );
});
