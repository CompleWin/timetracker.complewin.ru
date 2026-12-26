import { describe, expect, it } from "vitest";
import { api, type TestResponse, type TestSession } from "./harness/api.ts";
import { expectApiError, expectValidationError } from "./harness/assertions.ts";
import { atClock, atSecond, clockIso } from "./harness/clock.ts";
import {
  addSession,
  editSession,
  interval,
  requestAddSession,
  requestEditSession,
} from "./harness/manual-sessions.ts";
import { requireStatus, type SessionOpts } from "./harness/rest.ts";
import { loginAs } from "./harness/session.ts";
import { archiveTask, createTask, getTask, taskPath, updateTask } from "./harness/tasks.ts";
import {
  getActiveTimers,
  getTaskSessions,
  getTimerSession,
  loginWithTask,
  sessionPath,
  stopTimer,
  type TestTimerSession,
} from "./harness/timers.ts";

type SessionWithRun = TestTimerSession & {
  runId: string | null;
};

const AT_10_00 = atClock("10:00");
const AT_10_20 = atClock("10:20");
const AT_10_40 = atClock("10:40");
const AT_11_00 = atClock("11:00");
const MAX_KEY_LENGTH = 128;

function withKey(key: string, opts: SessionOpts = {}): SessionOpts {
  return { ...opts, headers: { ...opts.headers, "Idempotency-Key": key } };
}

function requestStartBody(
  session: TestSession,
  taskId: string,
  body?: unknown,
  opts: SessionOpts = {},
): Promise<TestResponse> {
  return api.post(`${taskPath(taskId)}/start`, body, { ...opts, as: session });
}

function requestStopBody(
  session: TestSession,
  sessionId: string,
  body?: unknown,
  opts: SessionOpts = {},
): Promise<TestResponse> {
  return api.post(`${sessionPath(sessionId)}/stop`, body, { ...opts, as: session });
}

async function startRun(
  session: TestSession,
  taskId: string,
  opts: SessionOpts = {},
  body?: unknown,
): Promise<SessionWithRun> {
  const response = await requestStartBody(session, taskId, body, opts);
  return requireStatus(response, 201, `POST ${taskPath(taskId)}/start`).body
    .session as SessionWithRun;
}

describe("попольный LWW в PATCH /api/sessions/:id", () => {
  it("8. офлайн-правка начала (09:55) и заметки «План» в 10:30 после онлайн-правки заметки «Итог» в 10:40 сохраняет 09:55 и «Итог»", async () => {
    const { session, task } = await loginWithTask();
    const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);
    await editSession(session, created.id, { note: "Итог" }, AT_10_40);

    const response = await requestEditSession(
      session,
      created.id,
      {
        startedAt: clockIso("09:55"),
        note: "План",
        fieldEditedAt: {
          startedAt: clockIso("10:30"),
          note: clockIso("10:30"),
        },
      },
      AT_11_00,
    );

    expect(response).toMatchObject({
      status: 200,
      body: {
        session: {
          id: created.id,
          startedAt: clockIso("09:55"),
          endedAt: clockIso("10:20"),
          durationSec: 1500,
          note: "Итог",
        },
      },
    });
    expect(await getTimerSession(session, created.id, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        session: {
          id: created.id,
          startedAt: clockIso("09:55"),
          endedAt: clockIso("10:20"),
          note: "Итог",
        },
      },
    });
  });

  it("8. если «План» ввели в 10:45 после онлайн-правки «Итог» в 10:40, сохраняются 09:55 и «План»", async () => {
    const { session, task } = await loginWithTask();
    const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);
    await editSession(session, created.id, { note: "Итог" }, AT_10_40);

    const response = await requestEditSession(
      session,
      created.id,
      {
        startedAt: clockIso("09:55"),
        note: "План",
        fieldEditedAt: {
          startedAt: clockIso("10:30"),
          note: clockIso("10:45"),
        },
      },
      AT_11_00,
    );

    expect(response).toMatchObject({
      status: 200,
      body: {
        session: {
          id: created.id,
          startedAt: clockIso("09:55"),
          endedAt: clockIso("10:20"),
          note: "План",
        },
      },
    });
  });

  it("8. порядок доставки не влияет: когда все переданные поля проиграли, возвращается 200 с актуальной версией без изменений", async () => {
    const { session, task } = await loginWithTask();
    const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);

    expect(
      await requestEditSession(
        session,
        created.id,
        { note: "План", fieldEditedAt: { note: clockIso("10:45") } },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200, body: { session: { note: "План" } } });

    expect(
      await requestEditSession(
        session,
        created.id,
        { note: "Итог", fieldEditedAt: { note: clockIso("10:40") } },
        atClock("11:05"),
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: {
          id: created.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:20"),
          note: "План",
        },
      },
    });
  });

  it("8. равенство fieldEditedAt применяет правку, очистка заметки тоже участвует в LWW", async () => {
    const { session, task } = await loginWithTask();
    const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);
    await editSession(session, created.id, { note: "Итог" }, AT_10_40);

    expect(
      await requestEditSession(
        session,
        created.id,
        { note: "", fieldEditedAt: { note: clockIso("10:30") } },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200, body: { session: { note: "Итог" } } });

    expect(
      await requestEditSession(
        session,
        created.id,
        { note: "Равная метка", fieldEditedAt: { note: clockIso("10:40") } },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200, body: { session: { note: "Равная метка" } } });

    expect(
      await requestEditSession(
        session,
        created.id,
        { note: "", fieldEditedAt: { note: clockIso("10:45") } },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200, body: { session: { note: "" } } });
  });

  it("8. fieldEditedAt со смещением нормализуется при сравнении моментов правки", async () => {
    const { session, task } = await loginWithTask();
    const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);
    await editSession(session, created.id, { note: "Итог" }, AT_10_40);

    expect(
      await requestEditSession(
        session,
        created.id,
        { note: "Со смещением", fieldEditedAt: { note: "2030-01-01T13:45:00+03:00" } },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200, body: { session: { note: "Со смещением" } } });
  });

  it.each(["startedAt", "endedAt", "note"] as const)(
    "8. невалидный ISO в fieldEditedAt.%s даёт 400 validation_error с details.fields",
    async (field) => {
      const { session, task } = await loginWithTask();
      const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);

      const response = await requestEditSession(
        session,
        created.id,
        {
          note: "Проверка",
          fieldEditedAt: { [field]: "not-a-date" },
        },
        AT_11_00,
      );

      expectValidationError(response, [`fieldEditedAt.${field}`]);
    },
  );
});

describe("заголовок Idempotency-Key", () => {
  it("11. повтор POST /api/tasks/:id/sessions с тем же Idempotency-Key возвращает исходные 201 и тело, не создаёт дубликат, учитывает время один раз и не откатывает правку", async () => {
    const { session, task } = await loginWithTask();
    const body = { ...interval("09:00", "09:30"), note: "Черновик" };
    const opts = withKey("add-session-1", AT_10_00);

    const first = await requestAddSession(session, task.id, body, opts);
    expect(first).toMatchObject({
      status: 201,
      body: {
        session: {
          startedAt: clockIso("09:00"),
          endedAt: clockIso("09:30"),
          durationSec: 1800,
          note: "Черновик",
        },
      },
    });
    const createdId = (first.body.session as SessionWithRun).id;

    await editSession(session, createdId, { note: "Обновлено" }, AT_10_20);

    const repeat = await requestAddSession(
      session,
      task.id,
      body,
      withKey("add-session-1", AT_10_40),
    );
    expect(repeat.status).toBe(201);
    expect(repeat.body).toEqual(first.body);

    const sessions = (await getTaskSessions(session, task.id, {}, AT_10_40)).body
      .sessions as SessionWithRun[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: createdId, note: "Обновлено", durationSec: 1800 });
    expect(await getTask(session, task.id, AT_10_40)).toMatchObject({
      status: 200,
      body: { task: { totalSec: 1800 } },
    });
  });

  it("11. повтор POST /api/tasks/:id/start с тем же Idempotency-Key возвращает исходные 201 и тело и не запускает таймер заново после остановки", async () => {
    const { session, task } = await loginWithTask();
    const startBody = { startedAt: clockIso("10:00") };

    const first = await requestStartBody(
      session,
      task.id,
      startBody,
      withKey("start-key-1", atClock("10:05")),
    );
    expect(first.status).toBe(201);

    await stopTimer(session, task.id, AT_10_20);

    const repeat = await requestStartBody(
      session,
      task.id,
      startBody,
      withKey("start-key-1", AT_10_40),
    );
    expect(repeat.status).toBe(201);
    expect(repeat.body).toEqual(first.body);
    expect(await getActiveTimers(session, AT_10_40)).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });
    expect(await getTaskSessions(session, task.id, {}, AT_10_40)).toMatchObject({
      status: 200,
      body: { sessions: [{ endedAt: clockIso("10:20"), durationSec: 1200 }] },
    });
  });

  it("11. повтор POST /api/sessions/:id/stop с тем же Idempotency-Key возвращает исходные 200 и тело и не откатывает более новую ручную правку", async () => {
    const { session, task } = await loginWithTask();
    const running = await startRun(session, task.id, AT_10_00);
    const stopBody = { stoppedAt: clockIso("10:20"), runId: running.runId };

    const first = await requestStopBody(
      session,
      running.id,
      stopBody,
      withKey("stop-key-1", atClock("10:25")),
    );
    expect(first).toMatchObject({
      status: 200,
      body: { session: { id: running.id, endedAt: clockIso("10:20") } },
    });

    await editSession(session, running.id, { endedAt: clockIso("10:28") }, AT_10_40);

    const repeat = await requestStopBody(
      session,
      running.id,
      stopBody,
      withKey("stop-key-1", AT_11_00),
    );
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual(first.body);
    expect(await getTimerSession(session, running.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { session: { id: running.id, endedAt: clockIso("10:28"), durationSec: 1680 } },
    });
  });

  it("11. повтор PATCH /api/sessions/:id с тем же Idempotency-Key возвращает исходные 200 и тело и не откатывает более новую правку", async () => {
    const { session, task } = await loginWithTask();
    const created = await addSession(session, task.id, interval("10:00", "10:20"), AT_10_20);

    const first = await requestEditSession(
      session,
      created.id,
      { note: "Первая" },
      withKey("patch-key-1", AT_10_40),
    );
    expect(first).toMatchObject({
      status: 200,
      body: { session: { id: created.id, note: "Первая" } },
    });

    await editSession(session, created.id, { note: "Вторая" }, atClock("10:45"));

    const repeat = await requestEditSession(
      session,
      created.id,
      { note: "Первая" },
      withKey("patch-key-1", AT_11_00),
    );
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual(first.body);
    expect(await getTimerSession(session, created.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { session: { id: created.id, note: "Вторая" } },
    });
  });

  it("11. после ошибки 4xx повтор с тем же Idempotency-Key выполняется заново", async () => {
    const { session, task } = await loginWithTask();
    await archiveTask(session, task.id, atSecond(10));

    expectApiError(
      await requestAddSession(
        session,
        task.id,
        interval("09:00", "09:30"),
        withKey("retry-after-4xx-session", AT_10_00),
      ),
      "task_archived",
    );
    expectApiError(
      await requestStartBody(
        session,
        task.id,
        { startedAt: clockIso("10:00") },
        withKey("retry-after-4xx-start", AT_10_20),
      ),
      "task_archived",
    );

    await updateTask(session, task.id, { archived: false }, AT_10_20);

    const added = await requestAddSession(
      session,
      task.id,
      interval("09:00", "09:30"),
      withKey("retry-after-4xx-session", AT_10_20),
    );
    expect(added).toMatchObject({ status: 201 });
    const sessionId = (added.body.session as SessionWithRun).id;

    expect(
      await requestStartBody(
        session,
        task.id,
        { startedAt: clockIso("10:00") },
        withKey("retry-after-4xx-start", AT_10_20),
      ),
    ).toMatchObject({ status: 201 });

    expectValidationError(
      await requestEditSession(
        session,
        sessionId,
        { endedAt: clockIso("08:30") },
        withKey("retry-after-4xx-patch", AT_10_40),
      ),
      ["endedAt"],
    );
    expect(
      await requestEditSession(
        session,
        sessionId,
        { note: "Исправлено" },
        withKey("retry-after-4xx-patch", AT_10_40),
      ),
    ).toMatchObject({ status: 200, body: { session: { id: sessionId, note: "Исправлено" } } });
  });

  it("11. Idempotency-Key изолирован между пользователями", async () => {
    const { session: firstSession } = await loginAs({ telegramId: 1 }, atSecond(0));
    const firstTask = await createTask(firstSession, { title: "Задача 1" }, atSecond(0));
    const { session: secondSession } = await loginAs({ telegramId: 2 }, atSecond(0));
    const secondTask = await createTask(secondSession, { title: "Задача 2" }, atSecond(0));

    const firstResponse = await requestAddSession(
      firstSession,
      firstTask.id,
      interval("09:00", "09:30"),
      withKey("same-user-key", AT_10_00),
    );
    const secondResponse = await requestAddSession(
      secondSession,
      secondTask.id,
      interval("09:00", "09:30"),
      withKey("same-user-key", AT_10_00),
    );

    expect(firstResponse.status).toBe(201);
    expect(secondResponse.status).toBe(201);
    expect((secondResponse.body.session as SessionWithRun).taskId).toBe(secondTask.id);
    expect((secondResponse.body.session as SessionWithRun).id).not.toBe(
      (firstResponse.body.session as SessionWithRun).id,
    );
  });

  it("11. устаревший Idempotency-Key старше 30 дней очищается при новой записи, а свежие и чужие ключи сохраняются", async () => {
    const day0 = { now: "2026-10-01T10:00:00.000Z" };
    const day16 = { now: "2026-10-17T10:00:00.000Z" };
    const day31 = { now: "2026-11-01T10:00:01.000Z" };

    const { session: firstSession } = await loginAs({ telegramId: 101 }, day0);
    const firstTask = await createTask(firstSession, { title: "Задача 1" }, day0);
    const { session: secondSession } = await loginAs({ telegramId: 102 }, day0);
    const secondTask = await createTask(secondSession, { title: "Задача 2" }, day0);

    const firstCreated = await requestAddSession(
      firstSession,
      firstTask.id,
      { startedAt: "2026-10-01T09:00:00.000Z", endedAt: "2026-10-01T09:30:00.000Z" },
      withKey("old-key", day0),
    );
    expect(firstCreated.status).toBe(201);
    const firstOldId = (firstCreated.body.session as SessionWithRun).id;

    const secondCreated = await requestAddSession(
      secondSession,
      secondTask.id,
      { startedAt: "2026-10-01T09:00:00.000Z", endedAt: "2026-10-01T09:30:00.000Z" },
      withKey("old-key", day0),
    );
    expect(secondCreated.status).toBe(201);
    const secondOldId = (secondCreated.body.session as SessionWithRun).id;

    const freshEdited = await requestEditSession(
      firstSession,
      firstOldId,
      { note: "Свежая" },
      withKey("fresh-key", day16),
    );
    expect(freshEdited).toMatchObject({
      status: 200,
      body: { session: { id: firstOldId, note: "Свежая" } },
    });
    // Продлеваем сессию второго пользователя без записи новых ключей.
    expect(await getTimerSession(secondSession, secondOldId, day16)).toMatchObject({
      status: 200,
    });

    // Новая запись спустя 31 день очищает ключи пользователя старше 30 дней.
    expect(
      await requestEditSession(
        firstSession,
        firstOldId,
        { note: "Актуальная" },
        withKey("cleanup-trigger", day31),
      ),
    ).toMatchObject({ status: 200, body: { session: { id: firstOldId, note: "Актуальная" } } });

    // Ключ возрастом 15 дней сохранён и не откатывает более свежую правку.
    expect(
      await requestEditSession(
        firstSession,
        firstOldId,
        { note: "Откат" },
        withKey("fresh-key", day31),
      ),
    ).toMatchObject({ status: 200, body: { session: { id: firstOldId, note: "Свежая" } } });
    expect(await getTimerSession(firstSession, firstOldId, day31)).toMatchObject({
      body: { session: { note: "Актуальная" } },
    });

    // Ключ другого пользователя не затронут.
    expect(
      await requestAddSession(
        secondSession,
        secondTask.id,
        { startedAt: "2026-11-01T09:00:00.000Z", endedAt: "2026-11-01T09:10:00.000Z" },
        withKey("old-key", day31),
      ),
    ).toMatchObject({ status: 201, body: { session: { id: secondOldId } } });

    // Удалённый старый ключ первого пользователя выполняется заново.
    const recreated = await requestAddSession(
      firstSession,
      firstTask.id,
      { startedAt: "2026-11-01T09:00:00.000Z", endedAt: "2026-11-01T09:10:00.000Z" },
      withKey("old-key", day31),
    );
    expect(recreated.status).toBe(201);
    expect((recreated.body.session as SessionWithRun).id).not.toBe(firstOldId);
  });

  it("11. Idempotency-Key длиной 128 символов допустим на всех четырёх маршрутах", async () => {
    const { session, task } = await loginWithTask();
    const maxKey = "k".repeat(MAX_KEY_LENGTH);

    const created = await requestAddSession(
      session,
      task.id,
      interval("09:00", "09:30"),
      withKey(`s${maxKey.slice(1)}`, AT_10_00),
    );
    expect(created.status).toBe(201);
    const sessionId = (created.body.session as SessionWithRun).id;

    expect(
      await requestEditSession(
        session,
        sessionId,
        { note: "OK" },
        withKey(`p${maxKey.slice(1)}`, AT_10_00),
      ),
    ).toMatchObject({ status: 200 });

    const started = await requestStartBody(
      session,
      task.id,
      { startedAt: clockIso("10:00") },
      withKey(`t${maxKey.slice(1)}`, AT_10_20),
    );
    expect(started.status).toBe(201);
    const running = started.body.session as SessionWithRun;

    expect(
      await requestStopBody(
        session,
        running.id,
        { stoppedAt: clockIso("10:15"), runId: running.runId },
        withKey(`e${maxKey.slice(1)}`, AT_10_20),
      ),
    ).toMatchObject({ status: 200 });
  });

  it("11. повтор с тем же Idempotency-Key через POST /sessions после успешного /start возвращает исходный запуск без дубликата", async () => {
    const { session, task } = await loginWithTask();
    const key = "start-then-stop-retry-key";

    const started = await requestStartBody(
      session,
      task.id,
      { startedAt: clockIso("10:00") },
      withKey(key, AT_10_20),
    );
    expect(started.status).toBe(201);
    const running = started.body.session as SessionWithRun;

    const retriedAsCreate = await requestAddSession(
      session,
      task.id,
      interval("10:00", "10:20"),
      withKey(key, AT_10_40),
    );

    expect(retriedAsCreate).toMatchObject({
      status: 201,
      body: {
        session: {
          id: running.id,
          startedAt: clockIso("10:00"),
          endedAt: null,
          runId: running.runId,
        },
      },
    });
    expect(retriedAsCreate.body.mergedSessionIds).toBeUndefined();
    expect(await getTaskSessions(session, task.id, AT_10_40)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: running.id, endedAt: null }] },
    });
  });

  it("11. POST /sessions, объединившийся с идущим таймером, возвращает непустой mergedSessionIds", async () => {
    const { session, task } = await loginWithTask();
    const running = await startRun(session, task.id, AT_10_00);

    const created = await requestAddSession(session, task.id, interval("09:00", "09:59"), AT_10_20);

    expect(created).toMatchObject({
      status: 201,
      body: {
        session: {
          startedAt: clockIso("09:00"),
          endedAt: null,
          runId: running.runId,
        },
        mergedSessionIds: [running.id],
      },
    });
  });

  it.each([
    ["пустая строка", ""],
    ["129 символов", "k".repeat(MAX_KEY_LENGTH + 1)],
    ["управляющий символ 0x7f", "bad\x7fkey"],
    ["управляющий символ 0x01", "bad\x01key"],
  ])(
    "11. невалидный Idempotency-Key (%s) даёт 400 validation_error с полем Idempotency-Key на всех четырёх маршрутах",
    async (_, invalidKey) => {
      const { session, task } = await loginWithTask();
      const created = await addSession(session, task.id, interval("09:00", "09:30"), AT_10_00);
      const running = await startRun(session, task.id, AT_10_20);

      expectValidationError(
        await requestAddSession(
          session,
          task.id,
          interval("08:00", "08:30"),
          withKey(invalidKey, AT_10_40),
        ),
        ["Idempotency-Key"],
      );
      expectValidationError(
        await requestEditSession(
          session,
          created.id,
          { note: "Невалидный ключ" },
          withKey(invalidKey, AT_10_40),
        ),
        ["Idempotency-Key"],
      );
      expectValidationError(
        await requestStartBody(
          session,
          task.id,
          { startedAt: clockIso("10:30") },
          withKey(invalidKey, AT_10_40),
        ),
        ["Idempotency-Key"],
      );
      expectValidationError(
        await requestStopBody(
          session,
          running.id,
          { stoppedAt: clockIso("10:30"), runId: running.runId },
          withKey(invalidKey, AT_10_40),
        ),
        ["Idempotency-Key"],
      );
    },
  );
});
