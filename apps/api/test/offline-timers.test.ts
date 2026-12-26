import { beforeEach, describe, expect, it } from "vitest";
import { api, type TestResponse, type TestSession } from "./harness/api.ts";
import { expectApiError, expectValidationError } from "./harness/assertions.ts";
import { atClock, atSecond, clockIso, clockSecondsIso } from "./harness/clock.ts";
import { db } from "./harness/db.ts";
import {
  addSession,
  editSession,
  expectOverlap,
  interval,
  MAX_NOTE_LENGTH,
  requestAddSession,
  requestEditSession,
} from "./harness/manual-sessions.ts";
import { MISSING_ID, requireStatus, type SessionOpts } from "./harness/rest.ts";
import { UUID, loginAs } from "./harness/session.ts";
import { archiveTask, createTask, getTask, taskPath } from "./harness/tasks.ts";
import {
  buttonsOf,
  callbackButton,
  fakeBot,
  loginWithBotAccess,
  messageWithButton,
  only,
  pressButton,
  sendText,
  type BotUser,
  type FakeBot,
  type Sender,
} from "./harness/telegram-bot.ts";
import {
  MAX_RUNNING_TIMERS,
  getActiveTimers,
  getTaskSessions,
  getTimerSession,
  loginWithTask,
  recordSession,
  requestStopSession,
  sessionPath,
  startTimer,
  stopTimer,
  type TestTimerSession,
} from "./harness/timers.ts";

type BotTaskContext = BotUser & {
  taskId: string;
  first: TestTimerSession;
};

const AT_10_00 = atClock("10:00");
const AT_10_20 = atClock("10:20");
const AT_10_25 = atClock("10:25");
const AT_10_40 = atClock("10:40");
const AT_11_00 = atClock("11:00");

let bot: FakeBot;

beforeEach(() => {
  bot = fakeBot();
});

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
): Promise<TestTimerSession> {
  const response = await requestStartBody(session, taskId, body, opts);
  return requireStatus(response, 201, `POST ${taskPath(taskId)}/start`).body
    .session as TestTimerSession;
}

async function stopViaTelegram(sender: Sender, opts: SessionOpts): Promise<void> {
  bot.forget();
  await sendText(sender, "/status", opts);
  const status = only(bot.sentMessages());
  const callbackData = only(buttonsOf(status)).callback_data;
  if (callbackData === undefined) throw new Error("Expected a stop callback");
  const press = await pressButton(sender, status, callbackData, opts);
  expect(press.response.status).toBe(200);
}

async function botTaskStartedAt10(): Promise<BotTaskContext> {
  const user = await loginWithBotAccess();
  const task = await createTask(user.session, { title: "Anki" }, atSecond(0));
  const first = await startRun(user.session, task.id, AT_10_00);
  return { ...user, taskId: task.id, first };
}

async function resumedAfterTelegramStop(): Promise<BotTaskContext & { resumed: TestTimerSession }> {
  const ctx = await botTaskStartedAt10();
  await stopViaTelegram(ctx.sender, AT_10_25);
  const resumed = await startRun(ctx.session, ctx.taskId, { now: clockSecondsIso("10:25:30") });
  return { ...ctx, resumed };
}

describe("runId в объекте Session", () => {
  it("18. кнопка Telegram останавливает таймер, созданный старым Worker после миграции", async () => {
    const { session, sender, first } = await botTaskStartedAt10();
    await db.all("DELETE FROM timer_runs WHERE entry_id = ?", first.id);
    await db.all("UPDATE time_entries SET run_id = NULL WHERE id = ?", first.id);

    await stopViaTelegram(sender, AT_10_20);
    expect(await getTimerSession(session, first.id, AT_10_25)).toMatchObject({
      body: { session: { endedAt: AT_10_20.now, durationSec: 1200 } },
    });
  });

  it("2. запуск таймера возвращает runId (UUID), ручная сессия возвращает runId: null, поле есть в GET ответах", async () => {
    const { session, task } = await loginWithTask();
    const manual = await addSession(session, task.id, interval("09:00", "09:30"), AT_10_00);
    const running = await startRun(session, task.id, AT_10_00);

    expect(manual).toMatchObject({ runId: null });
    expect(running).toMatchObject({ runId: expect.stringMatching(UUID) });
    expect(await getTimerSession(session, manual.id, AT_10_20)).toMatchObject({
      status: 200,
      body: { session: { id: manual.id, runId: null } },
    });
    expect(await getTimerSession(session, running.id, AT_10_20)).toMatchObject({
      status: 200,
      body: { session: { id: running.id, runId: running.runId } },
    });
    expect(await getActiveTimers(session, AT_10_20)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: running.id, runId: running.runId }] },
    });
    expect(await getTaskSessions(session, task.id, {}, AT_10_20)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          { id: running.id, runId: running.runId },
          { id: manual.id, runId: null },
        ],
      },
    });
  });

  it("2. продолжение недавней сессии с паузой до 60 с сохраняет id и startedAt, но выдаёт новый runId", async () => {
    const { session, task } = await loginWithTask();
    const first = await startRun(session, task.id, atSecond(0));
    await stopTimer(session, task.id, atSecond(60));

    const resumed = await startRun(session, task.id, atSecond(120));

    expect(resumed).toMatchObject({
      id: first.id,
      startedAt: first.startedAt,
      endedAt: null,
      runId: expect.stringMatching(UUID),
    });
    expect(resumed.runId).not.toBe(first.runId);
  });
});

describe("POST /api/tasks/:id/start с startedAt и завершённый офлайн-интервал", () => {
  it("2. завершённый офлайн-интервал 10:00–10:20 через POST /api/tasks/:id/sessions в 11:00 создаёт одну сессию 1200 с и не запускает таймер", async () => {
    const { session, task } = await loginWithTask();

    const response = await requestAddSession(session, task.id, interval("10:00", "10:20"), {
      ...AT_11_00,
      headers: { "Idempotency-Key": "offline-completed-1" },
    });

    expect(response).toMatchObject({
      status: 201,
      body: {
        session: {
          taskId: task.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:20"),
          durationSec: 1200,
          runId: null,
        },
      },
    });
    expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });
    expect(await getTask(session, task.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: null, totalSec: 1200 } },
    });
    expect(await getTaskSessions(session, task.id, {}, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [{ startedAt: clockIso("10:00"), endedAt: clockIso("10:20"), durationSec: 1200 }],
      },
    });
  });

  it("2. офлайн-запуск с startedAt 10:00 в 11:00 создаёт идущий таймер с startedAt 10:00, durationSec 3600 и runId", async () => {
    const { session, task } = await loginWithTask();

    const response = await requestStartBody(
      session,
      task.id,
      { startedAt: clockIso("10:00") },
      AT_11_00,
    );

    expect(response).toMatchObject({
      status: 201,
      body: {
        session: {
          id: expect.stringMatching(UUID),
          taskId: task.id,
          startedAt: clockIso("10:00"),
          endedAt: null,
          durationSec: 3600,
          runId: expect.stringMatching(UUID),
        },
      },
    });
    const started = response.body.session as TestTimerSession;
    expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: started.id,
            startedAt: clockIso("10:00"),
            endedAt: null,
            durationSec: 3600,
            runId: started.runId,
          },
        ],
      },
    });
    expect(await getTask(session, task.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: started.id, totalSec: 3600 } },
    });
  });

  it("2. startedAt со смещением нормализуется, startedAt равный now допустим, пустое тело {} использует now", async () => {
    const { session } = await loginAs({}, atSecond(0));
    const offsetTask = await createTask(session, { title: "Смещение" }, atSecond(0));
    const exactNowTask = await createTask(session, { title: "Точно сейчас" }, atSecond(0));
    const emptyBodyTask = await createTask(session, { title: "Пустое тело" }, atSecond(0));

    expect(
      await requestStartBody(
        session,
        offsetTask.id,
        { startedAt: "2030-01-01T13:00:00+03:00" },
        AT_11_00,
      ),
    ).toMatchObject({
      status: 201,
      body: { session: { startedAt: "2030-01-01T10:00:00.000Z" } },
    });

    expect(
      await requestStartBody(session, exactNowTask.id, { startedAt: AT_11_00.now }, AT_11_00),
    ).toMatchObject({
      status: 201,
      body: { session: { startedAt: AT_11_00.now, durationSec: 0 } },
    });

    expect(await requestStartBody(session, emptyBodyTask.id, {}, AT_11_00)).toMatchObject({
      status: 201,
      body: { session: { startedAt: AT_11_00.now, runId: expect.stringMatching(UUID) } },
    });
  });

  it.each([
    ["позже now", clockIso("11:01")],
    ["невалидный ISO", "not-a-timestamp"],
  ])(
    "2. POST /api/tasks/:id/start с startedAt (%s) даёт 400 с полем startedAt",
    async (_, value) => {
      const { session, task } = await loginWithTask();

      const response = await requestStartBody(session, task.id, { startedAt: value }, AT_11_00);

      expectValidationError(response, ["startedAt"]);
      expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
        status: 200,
        body: { sessions: [] },
      });
    },
  );

  it("2. офлайн-запуск с startedAt проверяет task_archived, already_running, too_many_running и overlap", async () => {
    const { session } = await loginAs({}, atSecond(0));
    const archived = await createTask(session, { title: "Архивная" }, atSecond(0));
    await archiveTask(session, archived.id, atSecond(10));
    expectApiError(
      await requestStartBody(session, archived.id, { startedAt: clockIso("10:00") }, AT_11_00),
      "task_archived",
    );

    const busy = await createTask(session, { title: "Идёт" }, atSecond(0));
    const running = await startTimer(session, busy.id, AT_10_20);
    const already = await requestStartBody(
      session,
      busy.id,
      { startedAt: clockIso("10:00") },
      AT_11_00,
    );
    expectApiError(already, "already_running");
    expect(already.body).toMatchObject({ error: { details: { sessionId: running.id } } });

    const overlapping = await createTask(session, { title: "Пересечение" }, atSecond(0));
    const existing = await addSession(
      session,
      overlapping.id,
      interval("10:10", "10:20"),
      AT_10_40,
    );
    expectOverlap(
      await requestStartBody(session, overlapping.id, { startedAt: clockIso("10:00") }, AT_11_00),
      existing,
    );

    for (let index = 1; index < MAX_RUNNING_TIMERS; index++) {
      const task = await createTask(session, { title: `Задача ${index}` }, atSecond(0));
      await startTimer(session, task.id, atSecond(index));
    }
    const extra = await createTask(session, { title: "Лишняя" }, atSecond(0));
    expectApiError(
      await requestStartBody(session, extra.id, { startedAt: clockIso("10:00") }, AT_11_00),
      "too_many_running",
    );
  });

  it("2. офлайн-запуск с startedAt продолжает недавнюю сессию при паузе ровно 60 с и создаёт новую при 61 с", async () => {
    const { session } = await loginAs({}, atSecond(0));
    const mergedTask = await createTask(session, { title: "Слияние" }, atSecond(0));
    const first = await startRun(session, mergedTask.id, atClock("09:30"));
    await stopTimer(session, mergedTask.id, atClock("09:59"));

    const continued = await startRun(session, mergedTask.id, AT_11_00, {
      startedAt: clockIso("10:00"),
    });
    expect(continued).toMatchObject({
      id: first.id,
      startedAt: clockIso("09:30"),
      endedAt: null,
      runId: expect.stringMatching(UUID),
    });
    expect(continued.runId).not.toBe(first.runId);
    expect(await getTaskSessions(session, mergedTask.id, {}, AT_11_00)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: first.id }] },
    });

    const separateTask = await createTask(session, { title: "Раздельно" }, atSecond(0));
    const earlier = await recordSession(
      session,
      separateTask.id,
      9 * 3600 + 30 * 60,
      9 * 3600 + 58 * 60 + 59,
    );

    const created = await startRun(session, separateTask.id, AT_11_00, {
      startedAt: clockIso("10:00"),
    });
    expect(created.id).not.toBe(earlier.id);
    expect(created).toMatchObject({ startedAt: clockIso("10:00"), endedAt: null });
    expect(
      (await getTaskSessions(session, separateTask.id, {}, AT_11_00)).body.sessions,
    ).toHaveLength(2);
  });
});

describe("POST /api/sessions/:id/stop с stoppedAt и runId", () => {
  it("3. остановка А в 10:30 и отправка завершённого Б (10:10–10:30) в 10:40 не останавливают В, запущенный в 10:35", async () => {
    const { session } = await loginAs({}, atSecond(0));
    const taskA = await createTask(session, { title: "А" }, atSecond(0));
    const taskB = await createTask(session, { title: "Б" }, atSecond(0));
    const taskC = await createTask(session, { title: "В" }, atSecond(0));

    const runningA = await startRun(session, taskA.id, AT_10_00);
    const runningC = await startRun(session, taskC.id, atClock("10:35"));

    expect(
      await requestStopBody(
        session,
        runningA.id,
        { stoppedAt: clockIso("10:30"), runId: runningA.runId },
        { ...AT_10_40, headers: { "Idempotency-Key": "stop-all-a" } },
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: {
          id: runningA.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:30"),
          durationSec: 1800,
        },
      },
    });
    expect(
      await requestAddSession(session, taskB.id, interval("10:10", "10:30"), {
        ...AT_10_40,
        headers: { "Idempotency-Key": "stop-all-b" },
      }),
    ).toMatchObject({
      status: 201,
      body: {
        session: {
          taskId: taskB.id,
          startedAt: clockIso("10:10"),
          endedAt: clockIso("10:30"),
          durationSec: 1200,
        },
      },
    });

    expect(await getActiveTimers(session, AT_10_40)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: runningC.id,
            taskId: taskC.id,
            startedAt: clockIso("10:35"),
            endedAt: null,
          },
        ],
      },
    });
    expect(await getTask(session, taskA.id, AT_10_40)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: null, totalSec: 1800 } },
    });
    expect(await getTask(session, taskB.id, AT_10_40)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: null, totalSec: 1200 } },
    });
  });

  it("6. таймер с 10:00 остановлен в Telegram в 10:25, офлайн-остановка 10:20 в 11:00 даёт конец 10:20 (1200 с), повтор ничего не меняет", async () => {
    const { session, sender, taskId, first } = await botTaskStartedAt10();
    await stopViaTelegram(sender, AT_10_25);

    const stopBody = { stoppedAt: clockIso("10:20"), runId: first.runId };
    const expected = {
      status: 200,
      body: {
        session: {
          id: first.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:20"),
          durationSec: 1200,
        },
      },
    };

    expect(await requestStopBody(session, first.id, stopBody, AT_11_00)).toMatchObject(expected);
    expect(await requestStopBody(session, first.id, stopBody, AT_11_00)).toMatchObject(expected);
    expect(await getTask(session, taskId, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: null, totalSec: 1200 } },
    });
    expect((await getTaskSessions(session, taskId, {}, AT_11_00)).body.sessions).toHaveLength(1);
  });

  it("6. таймер с 10:00 остановлен в Telegram в 10:20, более поздняя офлайн-остановка 10:25 в 11:00 оставляет 10:20 (1200 с), повтор ничего не меняет", async () => {
    const { session, sender, taskId, first } = await botTaskStartedAt10();
    await stopViaTelegram(sender, AT_10_20);

    const stopBody = { stoppedAt: clockIso("10:25"), runId: first.runId };
    const expected = {
      status: 200,
      body: {
        session: {
          id: first.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:20"),
          durationSec: 1200,
        },
      },
    };

    expect(await requestStopBody(session, first.id, stopBody, AT_11_00)).toMatchObject(expected);
    expect(await requestStopBody(session, first.id, stopBody, AT_11_00)).toMatchObject(expected);
    expect(await getTask(session, taskId, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: null, totalSec: 1200 } },
    });
  });

  it("6. офлайн-остановка 10:20 доставлена до нажатия в Telegram в 10:25: конец остаётся 10:20 (1200 с)", async () => {
    const { session, sender, taskId, first } = await botTaskStartedAt10();
    bot.forget();
    await sendText(sender, "/status", atClock("10:15"));
    const status = only(bot.sentMessages());

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:20"), runId: first.runId },
        atClock("10:21"),
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: clockIso("10:20"), durationSec: 1200 } },
    });

    const callbackData = only(buttonsOf(status)).callback_data;
    if (callbackData === undefined) throw new Error("Expected a stop callback");
    const press = await pressButton(sender, status, callbackData, AT_10_25);
    expect(press.response.status).toBe(200);
    expect(await getTimerSession(session, first.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: clockIso("10:20"), durationSec: 1200 } },
    });
    expect(await getTask(session, taskId, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { totalSec: 1200 } },
    });
  });

  it("6. офлайн-остановка идущего таймера при stoppedAt раньше startedAt даёт endedAt = startedAt и durationSec 0", async () => {
    const { session, task } = await loginWithTask();
    const running = await startRun(session, task.id, AT_10_00);

    expect(
      await requestStopBody(
        session,
        running.id,
        { stoppedAt: clockIso("09:50"), runId: running.runId },
        AT_10_20,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: {
          id: running.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:00"),
          durationSec: 0,
        },
      },
    });
  });

  it("6. офлайн-остановка с stoppedAt объединяет идущую сессию с соседней при паузе до 60 с и возвращает mergedSessionIds", async () => {
    const { session, task } = await loginWithTask();
    const longPrevNote = "a".repeat(MAX_NOTE_LENGTH - 10);
    const longRunNote = "b".repeat(100);
    const running = await startRun(session, task.id, AT_10_00);
    await editSession(session, running.id, { note: longRunNote }, atClock("10:01"));
    const previous = await addSession(
      session,
      task.id,
      { startedAt: clockIso("09:00"), endedAt: clockSecondsIso("09:59:30"), note: longPrevNote },
      atClock("10:02"),
    );
    expect(previous.id).not.toBe(running.id);
    await editSession(session, running.id, { note: "Финиш" }, atClock("10:03"));

    expect(
      await requestStopBody(
        session,
        running.id,
        { stoppedAt: clockIso("10:20"), runId: running.runId },
        AT_11_00,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: {
          id: previous.id,
          startedAt: clockIso("09:00"),
          endedAt: clockIso("10:20"),
          durationSec: 4800,
          note: `${longPrevNote}\nФиниш`,
        },
        mergedSessionIds: [running.id],
      },
    });
    expect(await getTaskSessions(session, task.id, {}, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: previous.id,
            startedAt: clockIso("09:00"),
            endedAt: clockIso("10:20"),
            durationSec: 4800,
          },
        ],
      },
    });
    expect(await getTask(session, task.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: null, totalSec: 4800 } },
    });
  });

  it("6. stoppedAt позже now или невалидный даёт 400 с полем stoppedAt; без тела повтор даёт 409 not_running; чужая сессия даёт 404", async () => {
    const { session, task } = await loginWithTask();
    const { session: otherSession } = await loginAs({ telegramId: 2 }, atSecond(0));
    const running = await startRun(session, task.id, AT_10_00);

    expectValidationError(
      await requestStopBody(session, running.id, { stoppedAt: clockIso("11:01") }, AT_11_00),
      ["stoppedAt"],
    );
    expectValidationError(
      await requestStopBody(session, running.id, { stoppedAt: "bad-iso" }, AT_11_00),
      ["stoppedAt"],
    );
    expectApiError(
      await requestStopBody(otherSession, running.id, { stoppedAt: clockIso("10:20") }, AT_11_00),
      "not_found",
    );
    expectApiError(
      await requestStopBody(session, MISSING_ID, { stoppedAt: clockIso("10:20") }, AT_11_00),
      "not_found",
    );

    expect(await requestStopSession(session, running.id, AT_10_20)).toMatchObject({ status: 200 });
    expectApiError(await requestStopSession(session, running.id, AT_10_25), "not_running");
  });
});

describe("запоздалая остановка первого запуска после продолжения сессии", () => {
  it("7. остановка в Telegram в 10:25, повторный запуск в 10:25:30, офлайн-остановка первого запуска 10:20 в 11:00 разделяет на 10:00–10:20 и идущую с 10:25:30", async () => {
    const { session, taskId, first, resumed } = await resumedAfterTelegramStop();
    expect(resumed.id).toBe(first.id);
    expect(resumed.runId).not.toBe(first.runId);

    const response = await requestStopBody(
      session,
      first.id,
      { stoppedAt: clockIso("10:20"), runId: first.runId },
      AT_11_00,
    );
    expect(response).toMatchObject({
      status: 200,
      body: {
        session: {
          id: first.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:20"),
          durationSec: 1200,
        },
        splitSession: {
          id: expect.stringMatching(UUID),
          startedAt: clockSecondsIso("10:25:30"),
          endedAt: null,
          runId: resumed.runId,
          durationSec: 2070,
        },
      },
    });
    const splitId = (response.body.splitSession as TestTimerSession).id;

    const activeResponse = await getActiveTimers(session, AT_11_00);
    expect(activeResponse).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: splitId,
            taskId,
            startedAt: clockSecondsIso("10:25:30"),
            endedAt: null,
            runId: resumed.runId,
            durationSec: 2070,
          },
        ],
      },
    });
    const activeId = (activeResponse.body.sessions as TestTimerSession[])[0]?.id;
    expect(activeId).toBe(splitId);

    const listResponse = await getTaskSessions(session, taskId, {}, AT_11_00);
    expect(listResponse.status).toBe(200);
    const sessions = listResponse.body.sessions as TestTimerSession[];
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:20"),
          durationSec: 1200,
        }),
        expect.objectContaining({
          id: activeId,
          startedAt: clockSecondsIso("10:25:30"),
          endedAt: null,
          runId: resumed.runId,
          durationSec: 2070,
        }),
      ]),
    );
    expect(await getTask(session, taskId, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: activeId, totalSec: 1200 + 2070 } },
    });
  });

  it("7. при паузе ровно 60 секунд (офлайн-остановка первого запуска 10:24:30) продолжает идти одна объединённая сессия с 10:00", async () => {
    const { session, taskId, first, resumed } = await resumedAfterTelegramStop();

    const response = await requestStopBody(
      session,
      first.id,
      { stoppedAt: clockSecondsIso("10:24:30"), runId: first.runId },
      AT_11_00,
    );
    expect(response).toMatchObject({ status: 200 });

    expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: first.id,
            taskId,
            startedAt: clockIso("10:00"),
            endedAt: null,
            runId: resumed.runId,
            durationSec: 3600,
          },
        ],
      },
    });
    const listResponse = await getTaskSessions(session, taskId, {}, AT_11_00);
    expect(listResponse.body.sessions).toHaveLength(1);
    expect(listResponse).toMatchObject({
      status: 200,
      body: {
        sessions: [
          { id: first.id, startedAt: clockIso("10:00"), endedAt: null, runId: resumed.runId },
        ],
      },
    });
    expect(await getTask(session, taskId, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { runningSessionId: first.id, totalSec: 3600 } },
    });
  });

  it("7. при паузе 61 секунда (офлайн-остановка первого запуска 10:24:29) сессия разделяется на две", async () => {
    const { session, taskId, first, resumed } = await resumedAfterTelegramStop();

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockSecondsIso("10:24:29"), runId: first.runId },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200 });

    const sessions = (await getTaskSessions(session, taskId, {}, AT_11_00)).body
      .sessions as TestTimerSession[];
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          startedAt: clockIso("10:00"),
          endedAt: clockSecondsIso("10:24:29"),
          durationSec: 1469,
        }),
        expect.objectContaining({
          startedAt: clockSecondsIso("10:25:30"),
          endedAt: null,
          runId: resumed.runId,
          durationSec: 2070,
        }),
      ]),
    );
  });

  it("7. более поздняя офлайн-остановка первого запуска (10:28) не останавливает второй продолженный запуск", async () => {
    const { session, taskId, first, resumed } = await resumedAfterTelegramStop();

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:28"), runId: first.runId },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200 });

    expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: first.id,
            taskId,
            startedAt: clockIso("10:00"),
            endedAt: null,
            runId: resumed.runId,
          },
        ],
      },
    });
  });

  it("7. если второй запуск начался через >60 с (новый id), запоздалая офлайн-остановка первого запуска уточняет только первую сессию", async () => {
    const { session, sender, taskId, first } = await botTaskStartedAt10();
    await stopViaTelegram(sender, AT_10_25);
    const second = await startRun(session, taskId, atClock("10:27"));
    expect(second.id).not.toBe(first.id);

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:20"), runId: first.runId },
        AT_11_00,
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: clockIso("10:20"), durationSec: 1200 } },
    });

    expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: second.id,
            startedAt: clockIso("10:27"),
            endedAt: null,
            runId: second.runId,
          },
        ],
      },
    });
  });
});

describe("ручное исправление конца поверх офлайн-остановок", () => {
  it("9. после остановки в Telegram (10:25) и ручной правки конца на 10:28 в 10:40 офлайн-остановка 10:20 в 11:00 оставляет 10:28, а новая ручная правка на 10:18 сохраняет 10:18", async () => {
    const { session, sender, taskId, first } = await botTaskStartedAt10();
    await stopViaTelegram(sender, AT_10_25);
    await editSession(session, first.id, { endedAt: clockIso("10:28") }, AT_10_40);

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:20"), runId: first.runId },
        AT_11_00,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: {
          id: first.id,
          startedAt: clockIso("10:00"),
          endedAt: clockIso("10:28"),
          durationSec: 1680,
        },
      },
    });
    expect(await getTask(session, taskId, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { totalSec: 1680 } },
    });

    expect(
      await editSession(session, first.id, { endedAt: clockIso("10:18") }, atClock("11:05")),
    ).toMatchObject({
      id: first.id,
      startedAt: clockIso("10:00"),
      endedAt: clockIso("10:18"),
      durationSec: 1080,
    });
    expect(await getTask(session, taskId, atClock("11:05"))).toMatchObject({
      status: 200,
      body: { task: { totalSec: 1080 } },
    });
  });

  it("9. ручная остановка идущего таймера через PATCH endedAt также не перезаписывается более ранней офлайн-остановкой", async () => {
    const { session, task } = await loginWithTask();
    const running = await startRun(session, task.id, AT_10_00);
    await editSession(session, running.id, { endedAt: clockIso("10:28") }, AT_10_40);

    expect(
      await requestStopBody(
        session,
        running.id,
        { stoppedAt: clockIso("10:20"), runId: running.runId },
        AT_11_00,
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: running.id, endedAt: clockIso("10:28"), durationSec: 1680 } },
    });
  });
});

describe("запоздалые действия после продолжения таймера", () => {
  it("16. ручной конец 10:18 сохраняет одну сессию после запоздалой остановки первого запуска", async () => {
    const { session, task } = await loginWithTask();
    const first = await startRun(session, task.id, AT_10_00);
    await stopTimer(session, task.id, AT_10_25);
    const resumed = await startRun(session, task.id, { now: clockSecondsIso("10:25:30") });
    expect(resumed.id).toBe(first.id);
    expect(resumed.runId).not.toBe(first.runId);

    const interval = {
      id: first.id,
      startedAt: clockIso("10:00"),
      endedAt: clockIso("10:18"),
      durationSec: 1080,
    };
    expect(
      await editSession(session, resumed.id, { endedAt: interval.endedAt }, AT_10_40),
    ).toMatchObject(interval);

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:20"), runId: first.runId },
        AT_11_00,
      ),
    ).toMatchObject({ status: 200, body: { session: interval } });
    expect(await getTaskSessions(session, task.id, {}, AT_11_00)).toMatchObject({
      status: 200,
      body: { sessions: [interval] },
    });
    expect(await getActiveTimers(session, AT_11_00)).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });
    expect(await getTask(session, task.id, AT_11_00)).toMatchObject({
      status: 200,
      body: { task: { totalSec: 1080 } },
    });
  });

  it("18. старая кнопка Telegram и прежний stop:<sessionId> не останавливают продолжение, актуальная кнопка останавливает", async () => {
    const { session, sender, taskId, first } = await botTaskStartedAt10();
    await sendText(sender, "/status", AT_10_20);
    const oldStatus = only(bot.sentMessages());
    const oldStop = `stop:${first.runId}`;
    expect(oldStatus.keyboard).toMatchObject([[{ callback_data: oldStop }]]);

    const legacyStop = `stop:${first.id}`;
    const legacyMessage = messageWithButton(sender, callbackButton("Anki", legacyStop));
    expect((await pressButton(sender, legacyMessage, legacyStop, AT_10_25)).response.status).toBe(
      200,
    );
    expect(await getTimerSession(session, first.id, AT_10_25)).toMatchObject({
      status: 200,
      body: { session: { endedAt: AT_10_25.now } },
    });

    const resumed = await startRun(session, taskId, { now: clockSecondsIso("10:25:30") });
    expect(resumed.id).toBe(first.id);
    expect(resumed.runId).not.toBe(first.runId);

    expect((await pressButton(sender, oldStatus, oldStop, AT_10_40)).response.status).toBe(200);
    expect((await pressButton(sender, legacyMessage, legacyStop, AT_10_40)).response.status).toBe(
      200,
    );
    expect(await getActiveTimers(session, AT_10_40)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: resumed.id, runId: resumed.runId, endedAt: null }] },
    });

    bot.forget();
    await sendText(sender, "/status", AT_11_00);
    const currentStatus = only(bot.sentMessages());
    const currentStop = `stop:${resumed.runId}`;
    expect(currentStatus.keyboard).toMatchObject([[{ callback_data: currentStop }]]);
    expect((await pressButton(sender, currentStatus, currentStop, AT_11_00)).response.status).toBe(
      200,
    );
    expect(await getTaskSessions(session, taskId, {}, AT_11_00)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: resumed.id, endedAt: AT_11_00.now, durationSec: 3600 }] },
    });
  });

  it("18. онлайн-остановка по X-STT-Run-Id находит таймер после слияния с более ранней ручной сессией", async () => {
    const { session, task } = await loginWithTask();
    const running = await startRun(session, task.id, AT_10_00);
    const merged = await addSession(
      session,
      task.id,
      { startedAt: clockIso("09:00"), endedAt: clockSecondsIso("09:59:30"), note: "Утро" },
      atClock("10:05"),
    );
    expect(merged.id).not.toBe(running.id);

    const stopped = await requestStopBody(session, running.id, undefined, {
      ...AT_10_20,
      headers: { "X-STT-Run-Id": running.runId ?? "", "Idempotency-Key": "stop-merged-online" },
    });
    expect(stopped).toMatchObject({
      status: 200,
      body: {
        session: {
          id: merged.id,
          startedAt: clockIso("09:00"),
          endedAt: AT_10_20.now,
          runId: running.runId,
        },
      },
    });
    expect(await getActiveTimers(session, AT_10_20)).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });

    const continued = await startRun(session, task.id, { now: clockSecondsIso("10:20:30") });
    expect(continued.id).toBe(merged.id);
    expect(continued.runId).not.toBe(running.runId);
    expectApiError(
      await requestStopBody(session, running.id, undefined, {
        ...AT_10_40,
        headers: { "X-STT-Run-Id": running.runId ?? "" },
      }),
      "not_running",
    );
    expect(await getActiveTimers(session, AT_10_40)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: merged.id, runId: continued.runId, endedAt: null }] },
    });
  });

  it("16. ручная правка конца у продолженной сессии защищает от разделения и инверсии после нового слияния", async () => {
    const { session, task } = await loginWithTask();
    const first = await startRun(session, task.id, AT_10_00);
    await stopTimer(session, task.id, AT_10_25);
    await startRun(session, task.id, { now: clockSecondsIso("10:25:30") });
    await editSession(session, first.id, { endedAt: clockIso("10:18") }, AT_10_40);

    await addSession(
      session,
      task.id,
      { startedAt: clockSecondsIso("10:18:30"), endedAt: clockIso("10:22"), note: "" },
      atClock("10:45"),
    );

    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:20"), runId: first.runId ?? undefined },
        AT_11_00,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: {
          id: first.id,
          startedAt: AT_10_00.now,
          endedAt: clockIso("10:22"),
          durationSec: 1320,
        },
      },
    });
    expect(await getTaskSessions(session, task.id, {}, AT_11_00)).toMatchObject({
      status: 200,
      body: {
        sessions: [
          {
            id: first.id,
            startedAt: AT_10_00.now,
            endedAt: clockIso("10:22"),
            durationSec: 1320,
          },
        ],
      },
    });
  });

  it("14. возобновление с более ранним началом и слиянием не оставляет ложную точку разделения от старого запуска", async () => {
    const { session, task } = await loginWithTask();
    const first = await startRun(session, task.id, atClock("09:00"));
    await stopTimer(session, task.id, { now: clockSecondsIso("09:59:30") });
    const second = await startRun(session, task.id, atClock("10:05"));
    await stopTimer(session, task.id, atClock("10:06"));

    const resumed = await requestEditSession(
      session,
      second.id,
      { startedAt: clockIso("10:00"), resume: true },
      atClock("10:10"),
    );
    expect(resumed).toMatchObject({
      status: 200,
      body: {
        session: { id: first.id, startedAt: clockIso("09:00"), endedAt: null },
        mergedSessionIds: [second.id],
      },
    });

    // 50s gap between 09:59:10 and resumed 10:00:00 must keep one merged session without splitting.
    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockSecondsIso("09:59:10"), runId: first.runId ?? undefined },
        atClock("10:15"),
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, startedAt: clockIso("09:00"), endedAt: null } },
    });
    expect(await getTaskSessions(session, task.id, {}, atClock("10:15"))).toMatchObject({
      status: 200,
      body: { sessions: [{ id: first.id, startedAt: clockIso("09:00"), endedAt: null }] },
    });

    // Stopping resumed run at 10:02 and then receiving an earlier stop of first run at 09:50 splits at 10:00..10:02.
    await requestStopBody(
      session,
      first.id,
      { stoppedAt: clockIso("10:02"), runId: resumed.body.session.runId ?? undefined },
      atClock("10:16"),
    );
    const split = await requestStopBody(
      session,
      first.id,
      { stoppedAt: clockIso("09:50"), runId: first.runId ?? undefined },
      atClock("10:17"),
    );
    expect(split).toMatchObject({
      status: 200,
      body: {
        session: { id: first.id, startedAt: clockIso("09:00"), endedAt: clockIso("09:50") },
        splitSession: { startedAt: clockIso("10:00"), endedAt: clockIso("10:02") },
      },
    });
  });

  it("8. возобновление через resume сохраняет LWW для endedAt и допускает раннюю офлайн-остановку нового запуска", async () => {
    const { session, task } = await loginWithTask();
    const first = await startRun(session, task.id, atClock("09:00"));
    await stopTimer(session, task.id, atClock("09:30"));
    await editSession(session, first.id, { endedAt: clockIso("09:28") }, atClock("10:10"));

    const resumed = await requestEditSession(
      session,
      first.id,
      { resume: true, fieldEditedAt: { endedAt: clockIso("10:20") } },
      atClock("10:20"),
    );
    expect(resumed).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: null } },
    });

    // Stale offline PATCH edited at 10:05 loses LWW against resume at 10:20.
    expect(
      await requestEditSession(
        session,
        first.id,
        { endedAt: clockIso("09:25"), fieldEditedAt: { endedAt: clockIso("10:05") } },
        atClock("10:21"),
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: null } },
    });

    // New run can still be stopped at 10:25 and refined to an earlier offline stop at 10:22.
    const newRunId = resumed.body.session.runId ?? undefined;
    await stopTimer(session, task.id, AT_10_25);
    expect(
      await requestStopBody(
        session,
        first.id,
        { stoppedAt: clockIso("10:22"), runId: newRunId },
        AT_10_40,
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: clockIso("10:22") } },
    });
  });
});
