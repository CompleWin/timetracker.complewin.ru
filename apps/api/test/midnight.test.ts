import { describe, expect, it } from "vitest";
import { addSession, editSession } from "./harness/manual-sessions.ts";
import { listSessions } from "./harness/period-sessions.ts";
import { loginAs } from "./harness/session.ts";
import { createTask, getTask } from "./harness/tasks.ts";
import { getTaskSessions, startTimer } from "./harness/timers.ts";

const SETUP = { now: "2026-11-27T12:00:00.000Z" };
const AFTER = { now: "2026-12-02T12:00:00.000Z" };
const NOVEMBER_29 = { from: "2026-11-29T00:00:00+03:00", to: "2026-11-30T00:00:00+03:00" };
const NOVEMBER_30 = { from: NOVEMBER_29.to, to: "2026-12-01T00:00:00+03:00" };
const DAY = { ...NOVEMBER_30, overlap: "true" };
const NIGHT = {
  startedAt: "2026-11-29T20:30:00.000Z",
  endedAt: "2026-11-29T22:00:00.000Z",
  note: "Ночная смена",
};

async function userWithTask(telegramId = 1) {
  const { session } = await loginAs({ telegramId }, SETUP);
  const task = await createTask(session, { title: "Работа" }, SETUP);
  return { session, task };
}

describe("GET /api/sessions: пересечение с сутками", () => {
  it("1. оба дня возвращают исходную сессию, обычный запрос отбирает по началу", async () => {
    const { session, task } = await userWithTask();
    const { id } = await addSession(session, task.id, NIGHT, AFTER);

    for (const period of [NOVEMBER_29, NOVEMBER_30]) {
      expect(await listSessions(session, { ...period, overlap: "true" }, AFTER)).toMatchObject({
        status: 200,
        body: { sessions: [{ id, taskId: task.id, ...NIGHT, durationSec: 5400 }] },
      });
    }
    expect(await listSessions(session, NOVEMBER_30, AFTER)).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });
  });

  it("2. идущая сессия пересекает новые сутки только после полуночи по часам сервера", async () => {
    const { session, task } = await userWithTask();
    const { id } = await startTimer(session, task.id, { now: NIGHT.startedAt });

    expect(await listSessions(session, DAY, { now: "2026-11-29T21:00:00.000Z" })).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });
    expect(await listSessions(session, DAY, { now: "2026-11-29T21:20:00.000Z" })).toMatchObject({
      status: 200,
      body: {
        sessions: [{ id, startedAt: NIGHT.startedAt, endedAt: null, durationSec: 3000 }],
      },
    });
  });

  it("3. после правки обе даты и журнал возвращают одну сессию с полной длительностью", async () => {
    const { session, task } = await userWithTask();
    const { id } = await addSession(session, task.id, NIGHT, AFTER);
    const changes = { endedAt: "2026-11-29T21:30:00.000Z", note: "Смена завершена" };
    await editSession(session, id, changes, AFTER);

    const expected = {
      status: 200,
      body: { sessions: [{ id, startedAt: NIGHT.startedAt, ...changes, durationSec: 3600 }] },
    };
    expect(await listSessions(session, { ...NOVEMBER_29, overlap: "true" }, AFTER)).toMatchObject(
      expected,
    );
    expect(await listSessions(session, DAY, AFTER)).toMatchObject(expected);
    expect(await getTaskSessions(session, task.id, {}, AFTER)).toMatchObject(expected);
    expect(await getTask(session, task.id, AFTER)).toMatchObject({
      status: 200,
      body: { task: { totalSec: 3600 } },
    });
  });

  it("4. начало в полночь входит в день, касания обеих границ не входят", async () => {
    const { session, task } = await userWithTask();
    const other = await createTask(session, { title: "Дежурство" }, SETUP);
    await addSession(session, task.id, { startedAt: NIGHT.startedAt, endedAt: DAY.from }, AFTER);
    const atMidnight = await addSession(
      session,
      other.id,
      { startedAt: DAY.from, endedAt: NIGHT.endedAt },
      AFTER,
    );
    await addSession(
      session,
      task.id,
      { startedAt: DAY.to, endedAt: "2026-12-01T01:00:00+03:00" },
      AFTER,
    );

    expect(await listSessions(session, DAY, AFTER)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: atMidnight.id }] },
    });
  });

  it("4. сессия, охватывающая весь запрошенный день, возвращается целиком", async () => {
    const { session, task } = await userWithTask();
    const times = { startedAt: "2026-11-28T19:00:00.000Z", endedAt: "2026-12-01T08:00:00.000Z" };
    const { id } = await addSession(session, task.id, times, AFTER);

    expect(await listSessions(session, DAY, AFTER)).toMatchObject({
      status: 200,
      body: { sessions: [{ id, ...times }] },
    });
  });

  it("5. параллельные сессии видны только владельцу и фильтруются по taskId", async () => {
    const { session, task } = await userWithTask();
    const other = await createTask(session, { title: "Звонок" }, SETUP);
    const stranger = await userWithTask(2);
    await addSession(stranger.session, stranger.task.id, NIGHT, AFTER);
    const night = await addSession(session, task.id, NIGHT, AFTER);
    const call = await addSession(
      session,
      other.id,
      { startedAt: "2026-11-30T00:15:00+03:00", endedAt: "2026-11-30T00:45:00+03:00" },
      AFTER,
    );

    expect(await listSessions(session, DAY, AFTER)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: night.id }, { id: call.id }] },
    });
    expect(await listSessions(session, { ...DAY, taskId: task.id }, AFTER)).toMatchObject({
      status: 200,
      body: { sessions: [{ id: night.id }] },
    });
    expect(await listSessions(session, { ...DAY, taskId: stranger.task.id }, AFTER)).toMatchObject({
      status: 200,
      body: { sessions: [] },
    });
  });
});
