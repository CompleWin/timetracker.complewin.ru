import type { Session, SessionChange, SessionWithTask, Task, User } from "@stt/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { markOffline, markOnline } from "../src/connection.ts";
import {
  hasKnownOverlap,
  projectPeriodSessions,
  projectTask,
  projectTaskSessions,
} from "../src/offline/projection.ts";
import { useOfflineStore } from "../src/stores/offline.ts";
import { stopTimers } from "../src/timers.ts";
import { installFakeBrowserStorage, type FakeIdbController } from "./helpers/fake-idb.ts";

const USER_A: User = {
  id: "user-a",
  telegramId: 1001,
  name: "User A",
  username: "user_a",
  locale: "ru",
  timezone: "UTC",
  showGaps: true,
  recentTasksLimit: 10,
  reminderThresholdMin: 180,
  botCanMessage: false,
  photoUrl: null,
};

const TASK_ANKI: Task = {
  id: "task-anki",
  title: "Anki",
  projectId: null,
  pinned: false,
  archived: false,
  archivedAt: null,
  totalSec: 3600,
  runningSessionId: null,
  lastStartedAt: "2026-01-15T10:00:00.000Z",
  notionPageUrl: null,
  notionDatabaseId: null,
  notionBlockPosition: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-15T10:00:00.000Z",
};

function iso(time: string, day = "2026-01-15"): string {
  return `${day}T${time}:00.000Z`;
}

function makeSession(
  id: string,
  startedAt: string,
  endedAt: string | null,
  overrides: Partial<Session> = {},
): Session {
  const durationSec =
    endedAt === null
      ? 0
      : Math.max(0, Math.floor((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  return {
    id,
    taskId: TASK_ANKI.id,
    startedAt,
    endedAt,
    durationSec,
    note: "",
    runId: null,
    ...overrides,
  };
}

function withTask(session: Session, task: Task = TASK_ANKI): SessionWithTask {
  return {
    ...session,
    task: { id: task.id, title: task.title, projectId: task.projectId },
  };
}

function jsonResponse(body: unknown, status = 200, nowIso = "2026-01-15T12:00:00.000Z"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Server-Now": nowIso,
    },
  });
}

function setOnline(online: boolean): void {
  Object.defineProperty(globalThis.navigator, "onLine", {
    value: online,
    configurable: true,
    writable: true,
  });
  if (online) markOnline();
  else markOffline();
}

async function syncOnline(store: ReturnType<typeof useOfflineStore>): Promise<void> {
  Object.defineProperty(globalThis.navigator, "onLine", {
    value: true,
    configurable: true,
    writable: true,
  });
  await store.flushQueue();
  for (let i = 0; i < 50 && store.syncing; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("offline review findings", () => {
  let storage: FakeIdbController;
  let originalFetch: typeof globalThis.fetch;

  beforeAll(() => {
    storage = installFakeBrowserStorage();
    originalFetch = globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    storage.uninstall();
  });

  beforeEach(() => {
    storage.reset();
    setActivePinia(createPinia());
    setOnline(true);
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new TypeError("Unexpected network call")),
    ) as unknown as typeof globalThis.fetch;
  });

  afterEach(async () => {
    const store = useOfflineStore();
    await store.hideOnLogout();
    store.$dispose();
    vi.restoreAllMocks();
  });

  it("1. правка новой офлайн-сессии после сдвига соседней сохраняет порядок и 149 минут без преждевременного слияния", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const serverSecond = makeSession("sess-2", iso("10:00"), iso("11:00"));
    store.saveHomeOverview(USER_A, [], [TASK_ANKI], []);
    store.saveHomeDay(
      USER_A,
      { from: iso("00:00"), to: "2026-01-16T00:00:00.000Z" },
      false,
      "2026-01-09T00:00:00.000Z",
      "2026-01-16T00:00:00.000Z",
      [withTask(serverSecond)],
      [withTask(serverSecond)],
      [],
    );

    setOnline(false);
    const created = await store.enqueueCreate(TASK_ANKI, {
      startedAt: iso("08:00"),
      endedAt: iso("09:00"),
      note: "",
    });
    await store.enqueueEdit(
      serverSecond,
      TASK_ANKI,
      { startedAt: iso("10:30") },
      { startedAt: iso("11:05") },
    );
    const localSession = makeSession(created.localSessionId, iso("08:00"), iso("09:00"));
    await store.enqueueEdit(
      localSession,
      TASK_ANKI,
      { endedAt: iso("09:59") },
      { endedAt: iso("11:06") },
    );

    // Simulate server with 60s merge rule.
    const dbSessions = new Map<string, Session>([[serverSecond.id, { ...serverSecond }]]);
    const calls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/sessions`) {
        const startedAt = String(body.startedAt);
        const endedAt = String(body.endedAt);
        const next = [...dbSessions.values()].find(
          (row) =>
            Date.parse(row.startedAt) >= Date.parse(endedAt) &&
            Date.parse(row.startedAt) - Date.parse(endedAt) <= 60_000,
        );
        if (next) {
          const merged = makeSession("sess-merged", startedAt, next.endedAt);
          dbSessions.delete(next.id);
          dbSessions.set(merged.id, merged);
          const change: SessionChange = { session: merged, mergedSessionIds: [next.id] };
          return jsonResponse(change, 201);
        }
        const createdSession = makeSession("sess-new", startedAt, endedAt);
        dbSessions.set(createdSession.id, createdSession);
        return jsonResponse({ session: createdSession } satisfies SessionChange, 201);
      }

      if (method === "PATCH" && url.startsWith("/api/sessions/")) {
        const id = url.slice("/api/sessions/".length);
        const existing = dbSessions.get(id);
        if (!existing) {
          return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
        }
        const startedAt = typeof body.startedAt === "string" ? body.startedAt : existing.startedAt;
        const endedAt = typeof body.endedAt === "string" ? body.endedAt : existing.endedAt;
        const updated = makeSession(id, startedAt, endedAt, { note: existing.note });
        dbSessions.set(id, updated);
        return jsonResponse({ session: updated } satisfies SessionChange, 200);
      }

      throw new Error(`Unexpected request ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);

    expect(store.pendingCount).toBe(0);
    expect(store.failedCount).toBe(0);
    expect(calls[0]).toBe(`/api/sessions/${serverSecond.id}`.replace(/^/, "PATCH "));
    const totalSec = [...dbSessions.values()].reduce((sum, s) => sum + s.durationSec, 0);
    expect(dbSessions.size).toBe(2);
    expect(totalSec).toBe(7140 + 1800);
  });

  it("2. после ошибки очистки currentUser при выходе новый запуск без сети не восстанавливает прежний профиль и сообщает о сбое", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);
    store.saveHomeOverview(USER_A, [], [TASK_ANKI], []);
    setOnline(false);
    await store.enqueueCreate(TASK_ANKI, {
      startedAt: iso("09:00"),
      endedAt: iso("09:30"),
      note: "Секретная заметка",
    });

    setOnline(true);
    storage.failNextDeleteOnStore("meta");
    await store.hideOnLogout();

    expect(store.storageError).toBe(true);
    expect(store.ownerUserId).toBeNull();

    // Fresh store simulating app relaunch offline.
    store.$dispose();
    setActivePinia(createPinia());
    setOnline(false);
    const reopened = useOfflineStore();
    const restored = await reopened.restoreOfflineUser();

    expect(restored).toBeNull();
    expect(reopened.ownerUserId).toBeNull();
    expect(reopened.snapshot).toBeNull();
    expect(reopened.records).toEqual([]);

    // Signing in online again preserves the owner's queued change.
    setOnline(true);
    const pendingBeforeLogin = new Map<string, boolean>();
    globalThis.fetch = vi.fn(async () => {
      pendingBeforeLogin.set("called", true);
      return jsonResponse({ error: { code: "internal_error" } }, 503);
    }) as unknown as typeof globalThis.fetch;
    await reopened.activateUser(USER_A);
    expect(reopened.records).toHaveLength(1);
    expect(reopened.records[0]?.kind).toBe("create");
  });

  it("3a. после 503 на старте и локальной остановки повтор создаёт завершённую сессию одним запросом без /start", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);
    setOnline(false);

    const started = await store.enqueueStart(TASK_ANKI, iso("10:00"), 0);
    expect(started).not.toBeNull();
    const localId = started?.localSessionId ?? "";

    const calls: { method: string; url: string; key: string | null }[] = [];
    let attempt = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const key = headers["Idempotency-Key"] ?? null;
      calls.push({ method, url, key });
      attempt += 1;

      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { code: "internal_error" } }), {
          status: 503,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "5",
            "X-Server-Now": iso("10:05"),
          },
        });
      }

      if (method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/sessions`) {
        const body = JSON.parse(String(init?.body)) as {
          startedAt: string;
          endedAt: string;
          note: string;
        };
        const created = makeSession("sess-done", body.startedAt, body.endedAt, {
          note: body.note,
        });
        return jsonResponse({ session: created } satisfies SessionChange, 201, iso("10:25"));
      }

      if (method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/start`) {
        const running = makeSession("sess-running", iso("10:00"), null, { runId: "run-1" });
        return jsonResponse({ session: running } satisfies SessionChange, 201, iso("10:25"));
      }

      // Drop network on any subsequent request after retry.
      throw new TypeError("Network down after retry");
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`/api/tasks/${TASK_ANKI.id}/start`);

    // User stops timer locally at 10:20 before retry.
    setOnline(false);
    await store.enqueueStopAll([withTask(makeSession(localId, iso("10:00"), null))], iso("10:20"));

    // Retry succeeds after Retry-After window and immediately loses connection afterward.
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
    await syncOnline(store);

    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      method: "POST",
      url: `/api/tasks/${TASK_ANKI.id}/sessions`,
      key: calls[0]?.key,
    });
    expect(store.pendingCount).toBe(0);
    expect(store.failedCount).toBe(0);
  });

  it("3b. если первый /start записался в базу и ответ потерялся, повтор через /sessions с тем же ключом не создаёт дубликат и доставляет остановку", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);
    setOnline(false);

    const started = await store.enqueueStart(TASK_ANKI, iso("10:00"), 0);
    expect(started).not.toBeNull();
    const localId = started?.localSessionId ?? "";

    const idempotencyReplies = new Map<string, SessionChange>();
    let stoppedOnServer: Session | null = null;
    const calls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const key = headers["Idempotency-Key"] ?? "";
      calls.push(`${method} ${url}`);

      const cached = idempotencyReplies.get(key);
      if (cached !== undefined) {
        return jsonResponse(cached, 201, iso("10:25"));
      }

      if (method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/start`) {
        const running = makeSession("sess-started", iso("10:00"), null, { runId: "run-1" });
        idempotencyReplies.set(key, { session: running });
        // Response lost after DB commit.
        throw new TypeError("Connection reset");
      }

      if (method === "POST" && url === "/api/sessions/sess-started/stop") {
        const body = JSON.parse(String(init?.body)) as { stoppedAt: string; runId?: string };
        expect(body.runId).toBe("run-1");
        stoppedOnServer = makeSession("sess-started", iso("10:00"), body.stoppedAt, {
          runId: "run-1",
        });
        return jsonResponse(
          { session: stoppedOnServer } satisfies SessionChange,
          200,
          iso("10:25"),
        );
      }

      throw new Error(`Unexpected request ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);

    setOnline(false);
    await store.enqueueStopAll([withTask(makeSession(localId, iso("10:00"), null))], iso("10:20"));

    // Clear retryAt by advancing clock via fake timers not needed if we wait or run after retryAt;
    // override Date.now slightly forward for retry delivery.
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);

    await syncOnline(store);

    expect(calls).toEqual([
      `POST /api/tasks/${TASK_ANKI.id}/start`,
      `POST /api/tasks/${TASK_ANKI.id}/sessions`,
      "POST /api/sessions/sess-started/stop",
    ]);
    expect(stoppedOnServer).toMatchObject({
      id: "sess-started",
      startedAt: iso("10:00"),
      endedAt: iso("10:20"),
      durationSec: 1200,
    });
    expect(store.pendingCount).toBe(0);
    expect(store.failedCount).toBe(0);
  });

  it("4. заметка после офлайн-остановки перепривязывается к новому ID сессии, объединённой на другом устройстве", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const runningOld = makeSession("sess-old", iso("10:00"), null, { runId: "run-1" });
    store.saveHomeOverview(USER_A, [], [TASK_ANKI], [withTask(runningOld)]);

    setOnline(false);
    await store.enqueueStopAll([withTask(runningOld)], iso("10:20"));
    await store.enqueueEdit(
      makeSession("sess-old", iso("10:00"), iso("10:20"), { runId: "run-1" }),
      TASK_ANKI,
      { note: "Важная заметка" },
      { note: iso("10:21") },
    );

    const mergedSession = makeSession("sess-merged", iso("09:00"), iso("10:20"), {
      runId: "run-1",
    });
    const patched: { id: string; note: string }[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (method === "POST" && url === "/api/sessions/sess-old/stop") {
        // Already merged earlier on another device, so no mergedSessionIds in this reply.
        return jsonResponse({ session: mergedSession } satisfies SessionChange, 200);
      }

      if (method === "PATCH" && url === "/api/sessions/sess-merged") {
        const note = String(body.note ?? "");
        patched.push({ id: "sess-merged", note });
        return jsonResponse({ session: { ...mergedSession, note } } satisfies SessionChange, 200);
      }

      if (method === "PATCH" && url === "/api/sessions/sess-old") {
        return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
      }

      throw new Error(`Unexpected request ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);

    expect(patched).toEqual([{ id: "sess-merged", note: "Важная заметка" }]);
    expect(store.pendingCount).toBe(0);
    expect(store.failedCount).toBe(0);
  });

  it("5. до повтора потерянного ответа создания проекция журнала и итога задачи не удваивает 30 минут", () => {
    const serverSession = makeSession("sess-server", iso("09:00"), iso("09:30"), {
      note: "План",
    });
    const serverTask: Task = {
      ...TASK_ANKI,
      totalSec: 1800,
      lastStartedAt: iso("09:00"),
    };
    const pendingCreate = {
      id: "q-1",
      userId: USER_A.id,
      kind: "create" as const,
      localSessionId: "local:1",
      taskId: TASK_ANKI.id,
      taskTitle: TASK_ANKI.title,
      projectId: null,
      startedAt: iso("09:00"),
      endedAt: iso("09:30"),
      note: "План",
      idempotencyKey: "key-1",
      attempted: true,
      retryAt: Date.now() + 5_000,
      createdAt: 1,
      status: "pending" as const,
    };

    const nowMs = Date.parse(iso("10:00"));
    const projectedSessions = projectTaskSessions(
      [serverSession],
      [pendingCreate],
      TASK_ANKI.id,
      nowMs,
    );
    const projectedTask = projectTask(serverTask, [serverSession], [pendingCreate], nowMs);
    const projectedPeriod = projectPeriodSessions(
      [withTask(serverSession)],
      [pendingCreate],
      new Map([[TASK_ANKI.id, serverTask]]),
      Date.parse(iso("00:00")),
      Date.parse("2026-01-16T00:00:00.000Z"),
      nowMs,
    );

    expect(projectedSessions).toHaveLength(1);
    expect(projectedTask.totalSec).toBe(1800);
    expect(projectedPeriod).toHaveLength(1);
    expect(projectedPeriod[0]?.durationSec).toBe(1800);
  });

  it("6. подтверждённая онлайн-остановка сохраняется в локальном снимке до повторной загрузки и переживает отключение сети", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const running = makeSession("sess-run", iso("10:00"), null, { runId: "run-1" });
    const runningTask: Task = { ...TASK_ANKI, totalSec: 0, runningSessionId: running.id };
    store.saveHomeOverview(USER_A, [], [runningTask], [withTask(running, runningTask)]);
    store.saveHomeDay(
      USER_A,
      { from: iso("00:00"), to: "2026-01-16T00:00:00.000Z" },
      false,
      "2026-01-09T00:00:00.000Z",
      "2026-01-16T00:00:00.000Z",
      [withTask(running, runningTask)],
      [withTask(running, runningTask)],
      [],
    );
    store.saveTaskDetail(USER_A, runningTask, null, [running], [withTask(running, runningTask)], {
      from: "2026-01-02T00:00:00.000Z",
      to: "2026-01-16T00:00:00.000Z",
    });

    const stopped = makeSession("sess-run", iso("10:00"), iso("10:20"), { runId: "run-1" });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && url === "/api/sessions/sess-run/stop") {
        return jsonResponse({ session: stopped } satisfies SessionChange, 200, iso("10:20"));
      }
      throw new TypeError("Network lost before reload");
    }) as unknown as typeof globalThis.fetch;

    await stopTimers([withTask(running, runningTask)]);

    // Simulate closing and reopening offline before any GET reload succeeds.
    store.$dispose();
    setActivePinia(createPinia());
    setOnline(false);
    const reopened = useOfflineStore();
    const restored = await reopened.restoreOfflineUser();

    expect(restored?.id).toBe(USER_A.id);
    expect(reopened.snapshot?.activeSessions).toEqual([]);
    expect(reopened.snapshot?.tasks[0]?.runningSessionId).toBeNull();
    expect(reopened.snapshot?.lastDay?.todaySessions[0]?.endedAt).toBe(iso("10:20"));
    expect(reopened.snapshot?.taskDetails[TASK_ANKI.id]?.task.runningSessionId).toBeNull();
    expect(reopened.snapshot?.taskDetails[TASK_ANKI.id]?.sessions[0]?.endedAt).toBe(iso("10:20"));
  });

  it("7. снимок страницы задачи получает активный таймер, запущенный и загруженный на главной", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const idleTask: Task = { ...TASK_ANKI, totalSec: 0, runningSessionId: null };
    store.saveTaskDetail(USER_A, idleTask, null, [], [], {
      from: "2026-01-02T00:00:00.000Z",
      to: "2026-01-16T00:00:00.000Z",
    });

    const running = makeSession("sess-home-start", iso("10:00"), null, { runId: "run-home" });
    const runningTask: Task = {
      ...idleTask,
      runningSessionId: running.id,
      lastStartedAt: running.startedAt,
    };
    store.saveHomeOverview(USER_A, [], [runningTask], [withTask(running, runningTask)]);

    const detail = store.snapshot?.taskDetails[TASK_ANKI.id];
    expect(detail?.task.runningSessionId).toBe(running.id);
    expect(detail?.sessions).toMatchObject([{ id: running.id, endedAt: null }]);
    expect(detail?.periodSessions).toMatchObject([{ id: running.id, endedAt: null }]);
  });

  it("8. hasKnownOverlap обнаруживает пересечение с сессией 1 января из снимка задачи при открытой главной за 15 января", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const jan1Session = makeSession(
      "sess-jan1",
      iso("09:00", "2026-01-01"),
      iso("10:00", "2026-01-01"),
    );
    store.saveTaskDetail(USER_A, TASK_ANKI, null, [jan1Session], [], {
      from: "2026-01-02T00:00:00.000Z",
      to: "2026-01-16T00:00:00.000Z",
    });
    store.saveHomeOverview(USER_A, [], [TASK_ANKI], []);
    store.saveHomeDay(
      USER_A,
      { from: iso("00:00", "2026-01-15"), to: iso("00:00", "2026-01-16") },
      false,
      iso("00:00", "2026-01-09"),
      iso("00:00", "2026-01-16"),
      [],
      [],
      [],
    );

    const known = store.knownSessions(
      [],
      [],
      [],
      new Map([[TASK_ANKI.id, TASK_ANKI]]),
      Date.parse(iso("12:00", "2026-01-15")),
    );
    expect(
      hasKnownOverlap(known, TASK_ANKI.id, iso("09:15", "2026-01-01"), iso("09:45", "2026-01-01")),
    ).toBe(true);
  });

  it("8b. более свежий снимок главной имеет приоритет над устаревшим снимком задачи за ту же неделю", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const realNow = Date.now;
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const staleSession = makeSession(
      "sess-jan15",
      iso("09:00", "2026-01-15"),
      iso("10:00", "2026-01-15"),
    );
    store.saveTaskDetail(USER_A, TASK_ANKI, null, [staleSession], [withTask(staleSession)], {
      from: iso("00:00", "2026-01-02"),
      to: iso("00:00", "2026-01-16"),
    });

    // Later home load shows sess-jan15 was deleted on server.
    fakeNow += 5_000;
    store.saveHomeOverview(USER_A, [], [TASK_ANKI], []);
    store.saveHomeDay(
      USER_A,
      { from: iso("00:00", "2026-01-15"), to: iso("00:00", "2026-01-16") },
      false,
      iso("00:00", "2026-01-09"),
      iso("00:00", "2026-01-16"),
      [],
      [],
      [],
    );

    const known = store.knownSessions(
      [],
      [],
      [],
      new Map([[TASK_ANKI.id, TASK_ANKI]]),
      Date.parse(iso("12:00", "2026-01-15")),
    );
    expect(
      hasKnownOverlap(known, TASK_ANKI.id, iso("09:15", "2026-01-15"), iso("09:45", "2026-01-15")),
    ).toBe(false);
  });

  it("7b. остановка таймера на главной обновляет сохранённый снимок страницы задачи", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const realNow = Date.now;
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const running = makeSession("sess-run", iso("10:00"), null, { runId: "run-1" });
    const runningTask: Task = { ...TASK_ANKI, totalSec: 0, runningSessionId: running.id };
    store.saveTaskDetail(USER_A, runningTask, null, [running], [withTask(running, runningTask)], {
      from: iso("00:00", "2026-01-02"),
      to: iso("00:00", "2026-01-16"),
    });

    fakeNow += 5_000;
    const stopped = makeSession("sess-run", iso("10:00"), iso("10:20"), { runId: "run-1" });
    const idleTask: Task = { ...TASK_ANKI, totalSec: 1200, runningSessionId: null };
    store.saveHomeOverview(USER_A, [], [idleTask], []);
    store.saveHomeDay(
      USER_A,
      { from: iso("00:00", "2026-01-15"), to: iso("00:00", "2026-01-16") },
      false,
      iso("00:00", "2026-01-09"),
      iso("00:00", "2026-01-16"),
      [withTask(stopped, idleTask)],
      [withTask(stopped, idleTask)],
      [],
    );

    const detail = store.taskDetailFor(TASK_ANKI.id);
    expect(detail?.task.runningSessionId).toBeNull();
    expect(detail?.sessions).toMatchObject([{ id: stopped.id, endedAt: iso("10:20") }]);
  });

  it("4b. удалённая на сервере сессия получает 404 и не перенаправляет заметку на чужую запись", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const runningOld = makeSession("sess-deleted", iso("10:00"), null, { runId: "run-del" });
    setOnline(false);
    await store.enqueueStopAll([withTask(runningOld)], iso("10:20"));
    await store.enqueueEdit(
      makeSession("sess-deleted", iso("10:00"), iso("10:20"), { runId: "run-del" }),
      TASK_ANKI,
      { note: "Заметка удалённой" },
      { note: iso("10:21") },
    );

    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404),
    ) as unknown as typeof globalThis.fetch;

    await syncOnline(store);

    expect(store.pendingCount).toBe(0);
    expect(store.failedCount).toBe(2);
    expect(store.failed.every((item) => item.failure?.code === "not_found")).toBe(true);
  });
});
