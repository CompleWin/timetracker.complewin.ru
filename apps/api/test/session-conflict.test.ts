import { describe, expect, it } from "vitest";
import { api } from "./harness/api.ts";
import { expectApiError, expectValidationError } from "./harness/assertions.ts";
import { atClock, clockIso } from "./harness/clock.ts";
import {
  EVENING,
  addSession,
  editSession,
  expectOverlap,
  expectStoredTimes,
  expectTaskSessionIds,
  interval,
  requestEditSession,
} from "./harness/manual-sessions.ts";
import { loginAs } from "./harness/session.ts";
import { archiveTask, createTask, getTask } from "./harness/tasks.ts";
import {
  MAX_RUNNING_TIMERS,
  getActiveTimers,
  getTimerSession,
  loginWithTask,
  startTimer,
  stopTimer,
} from "./harness/timers.ts";

async function twoSessions() {
  const { session, task } = await loginWithTask();
  const first = await addSession(session, task.id, interval("09:00", "09:10"), EVENING);
  const second = await addSession(session, task.id, interval("09:15", "09:45"), EVENING);
  return { session, task, first, second };
}

describe("14. PATCH /api/sessions/:id с заменой конфликтующих сессий", () => {
  it("убирает все указанные сессии вместе с правкой и повторяет исходный ответ по ключу", async () => {
    const { session, task, first, second } = await twoSessions();
    const third = await addSession(session, task.id, interval("10:00", "10:30"), EVENING);
    const body = {
      endedAt: clockIso("10:15"),
      note: "Журнал\nУстройство",
      replaceSessionIds: [second.id, third.id],
    };
    const opts = { ...EVENING, headers: { "Idempotency-Key": "resolve" } };
    const result = await requestEditSession(session, first.id, body, opts);
    expect(result).toMatchObject({
      status: 200,
      body: {
        session: { id: first.id, ...interval("09:00", "10:15"), note: body.note },
        mergedSessionIds: expect.arrayContaining([second.id, third.id]),
      },
    });
    expect(await requestEditSession(session, first.id, body, opts)).toMatchObject({
      status: 200,
      body: result.body,
    });
    await expectTaskSessionIds(session, task.id, [first], EVENING);
    expect(await getTask(session, task.id, EVENING)).toMatchObject({
      body: { task: { totalSec: 4500 } },
    });
    for (const removed of [second, third])
      expectApiError(await getTimerSession(session, removed.id, EVENING), "not_found");
  });

  it("возвращает и замененную запись, и поглощенного соседа", async () => {
    const { session, task, first, second } = await twoSessions();
    const third = await addSession(session, task.id, interval("10:00", "10:30"), EVENING);
    expect(
      await requestEditSession(
        session,
        first.id,
        { endedAt: clockIso("09:59"), replaceSessionIds: [second.id] },
        EVENING,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: { id: first.id, endedAt: third.endedAt },
        mergedSessionIds: expect.arrayContaining([second.id, third.id]),
      },
    });
  });

  it("при новом пересечении сообщает следующий конфликт и не удаляет первую запись", async () => {
    const { session, task, first, second } = await twoSessions();
    const third = await addSession(session, task.id, interval("10:00", "10:30"), EVENING);
    expectOverlap(
      await requestEditSession(
        session,
        first.id,
        { endedAt: clockIso("10:15"), replaceSessionIds: [second.id] },
        EVENING,
      ),
      third,
    );
    await expectStoredTimes(session, first, EVENING);
    await expectTaskSessionIds(session, task.id, [third, second, first], EVENING);
  });

  it("не удаляет собственную цель, чужую, отсутствующую или не конфликтующую сессию", async () => {
    const { session, task, first, second } = await twoSessions();
    const other = await createTask(session, { title: "Бег" }, EVENING);
    const unrelated = await addSession(session, other.id, interval("09:15", "09:45"), EVENING);
    const { session: stranger } = await loginAs({ telegramId: 12345678 }, EVENING);
    const privateTask = await createTask(stranger, { title: "Бег" }, EVENING);
    const foreign = await addSession(stranger, privateTask.id, interval("09:15", "09:45"), EVENING);
    const later = await addSession(session, task.id, interval("10:00", "10:30"), EVENING);
    for (const id of [first.id, unrelated.id, foreign.id, crypto.randomUUID(), later.id]) {
      expectValidationError(
        await requestEditSession(
          session,
          first.id,
          { endedAt: clockIso("09:30"), replaceSessionIds: [second.id, id] },
          EVENING,
        ),
        ["replaceSessionIds"],
      );
    }
    expectValidationError(
      await requestEditSession(
        session,
        first.id,
        { endedAt: clockIso("09:30"), replaceSessionIds: ["not-a-uuid"] },
        EVENING,
      ),
      ["replaceSessionIds"],
    );
    await expectStoredTimes(session, first, EVENING);
    await expectTaskSessionIds(session, task.id, [later, second, first], EVENING);
    await expectStoredTimes(stranger, foreign, EVENING);
  });

  it("проигравшая по времени правка не удаляет соседнюю запись", async () => {
    const { session, task, first, second } = await twoSessions();
    await editSession(session, first.id, { endedAt: clockIso("09:11") }, atClock("10:40"));
    expect(
      await requestEditSession(
        session,
        first.id,
        {
          endedAt: clockIso("09:30"),
          fieldEditedAt: { endedAt: clockIso("10:00") },
          replaceSessionIds: [second.id],
        },
        EVENING,
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: clockIso("09:11") } },
    });
    await expectTaskSessionIds(session, task.id, [second, first], EVENING);
  });
});

describe("14. продолжение таймера при разрешении пересечения", () => {
  it("выдает новый runId, прежний запуск не останавливает новый", async () => {
    const { session, task } = await loginWithTask();
    const first = await startTimer(session, task.id, atClock("09:00"));
    await stopTimer(session, task.id, atClock("09:30"));
    const response = await requestEditSession(
      session,
      first.id,
      { startedAt: clockIso("08:50"), resume: true },
      atClock("10:00"),
    );
    expect(response).toMatchObject({
      status: 200,
      body: {
        session: {
          id: first.id,
          startedAt: clockIso("08:50"),
          endedAt: null,
          runId: expect.any(String),
        },
      },
    });
    expect(response.body.session.runId).not.toBe(first.runId);
    expect(
      await api.post(
        `/api/sessions/${first.id}/stop`,
        { stoppedAt: clockIso("09:10"), runId: first.runId },
        { as: session, ...EVENING },
      ),
    ).toMatchObject({
      status: 200,
      body: { session: { id: first.id, endedAt: null, runId: response.body.session.runId } },
    });
    expect(await getActiveTimers(session, EVENING)).toMatchObject({
      body: { sessions: [{ id: first.id, runId: response.body.session.runId }] },
    });
  });

  it("при замене идущей сессии продолжает выбранную с новым запуском", async () => {
    const { session, task } = await loginWithTask();
    const first = await addSession(session, task.id, interval("09:00", "09:10"), EVENING);
    const running = await startTimer(session, task.id, atClock("10:00"));
    expect(
      await requestEditSession(
        session,
        first.id,
        { startedAt: first.startedAt, resume: true, replaceSessionIds: [running.id] },
        EVENING,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        session: { id: first.id, endedAt: null, runId: expect.any(String) },
        mergedSessionIds: [running.id],
      },
    });
    await expectTaskSessionIds(session, task.id, [first], EVENING);
  });

  it("при возобновлении проверяет ID замены даже при другом идущем таймере задачи", async () => {
    const { session, task, first, second } = await twoSessions();
    const running = await startTimer(session, task.id, atClock("10:00"));
    expectValidationError(
      await requestEditSession(
        session,
        first.id,
        { resume: true, replaceSessionIds: [crypto.randomUUID()] },
        EVENING,
      ),
      ["replaceSessionIds"],
    );
    expectApiError(
      await requestEditSession(
        session,
        first.id,
        { resume: true, replaceSessionIds: [second.id] },
        EVENING,
      ),
      "already_running",
    );
    expect(await getActiveTimers(session, EVENING)).toMatchObject({
      body: { sessions: [{ id: running.id }] },
    });
    await expectStoredTimes(session, first, EVENING);
    await expectStoredTimes(session, second, EVENING);
  });

  it("проверяет архив до возобновления", async () => {
    const { session, task } = await loginWithTask();
    const first = await addSession(session, task.id, interval("09:00", "09:10"), EVENING);
    await archiveTask(session, task.id, EVENING);
    expectApiError(
      await requestEditSession(
        session,
        first.id,
        { startedAt: first.startedAt, resume: true },
        EVENING,
      ),
      "task_archived",
    );
    await expectStoredTimes(session, first, EVENING);
  });

  it("не запускает двадцать первый таймер", async () => {
    const { session, task } = await loginWithTask();
    const first = await addSession(session, task.id, interval("09:00", "09:10"), EVENING);
    for (let i = 0; i < MAX_RUNNING_TIMERS; i++) {
      const extra = await createTask(session, { title: String(i) }, EVENING);
      await startTimer(session, extra.id, EVENING);
    }
    expectApiError(
      await requestEditSession(
        session,
        first.id,
        { startedAt: first.startedAt, resume: true },
        EVENING,
      ),
      "too_many_running",
    );
    await expectStoredTimes(session, first, EVENING);
  });
});
