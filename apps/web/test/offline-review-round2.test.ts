import type { Session, SessionChange, SessionWithTask, Task, User } from "@stt/shared";
import { createPinia, setActivePinia } from "pinia";
import { effectScope, nextTick } from "vue";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/api.ts";
import { markOffline, markOnline } from "../src/connection.ts";
import { useNoteAutosave } from "../src/note-autosave.ts";
import { applyConfirmation } from "../src/offline/confirmation.ts";
import { forgetLastUser, listUserQueue, readLastUserId } from "../src/offline/db.ts";
import { useOfflineStore } from "../src/stores/offline.ts";
import { useSessionStore } from "../src/stores/session.ts";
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

const USER_B: User = {
  ...USER_A,
  id: "user-b",
  telegramId: 1002,
  name: "User B",
  username: "user_b",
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

describe("offline review round 2 findings", () => {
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("1. forgetLastUser прежнего пользователя не скрывает нового активного пользователя", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);
    await store.activateUser(USER_B);

    // Simulates another tab still logged in as USER_A reacting to account switch.
    await forgetLastUser(USER_A.id);

    expect(await readLastUserId()).toBe(USER_B.id);
  });

  it("2. временный 503 на /api/me после офлайн-запуска сохраняет пользователя и возобновляет синхронизацию после восстановления", async () => {
    vi.stubGlobal("document", { documentElement: { lang: "ru" } });
    const offline = useOfflineStore();
    await offline.activateUser(USER_A);
    offline.saveHomeOverview(USER_A, [], [TASK_ANKI], []);
    setOnline(false);
    await offline.enqueueCreate(TASK_ANKI, {
      startedAt: iso("09:00"),
      endedAt: iso("09:30"),
      note: "Офлайн",
    });

    // Fresh boot offline.
    offline.$dispose();
    setActivePinia(createPinia());
    setOnline(false);
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    ) as unknown as typeof globalThis.fetch;

    const session = useSessionStore();
    const reopenedOffline = useOfflineStore();
    await session.ensureLoaded();
    expect(session.user?.id).toBe(USER_A.id);
    expect(session.unverified).toBe(true);

    // Network returns but /api/me temporarily responds 503.
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/me") return jsonResponse({ error: { code: "internal_error" } }, 503);
      throw new TypeError(`Unexpected ${url}`);
    }) as unknown as typeof globalThis.fetch;
    setOnline(true);

    await session.refreshTrackerSettings();
    expect(session.user?.id).toBe(USER_A.id);
    expect(session.unverified).toBe(true);
    expect(reopenedOffline.authPaused).toBe(true);
    expect(reopenedOffline.pendingCount).toBe(1);

    // Server recovers: /api/me returns 200 and queued session syncs.
    let syncedCreate = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === "/api/me" && (method === "GET" || method === "HEAD" || method === "PATCH")) {
        return jsonResponse({ user: USER_A }, 200);
      }
      if (url === `/api/tasks/${TASK_ANKI.id}/sessions` && method === "POST") {
        syncedCreate = true;
        return jsonResponse(
          {
            session: makeSession("sess-synced", iso("09:00"), iso("09:30"), { note: "Офлайн" }),
          } satisfies SessionChange,
          201,
        );
      }
      throw new TypeError(`Unexpected ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await session.refreshTrackerSettings();
    for (let i = 0; i < 50 && reopenedOffline.pendingCount > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(session.user?.id).toBe(USER_A.id);
    expect(session.unverified).toBe(false);
    expect(reopenedOffline.authPaused).toBe(false);
    expect(syncedCreate).toBe(true);
    expect(reopenedOffline.pendingCount).toBe(0);
  });

  it("5. splitSession перепривязывает правки и остановку второго запуска на S2 и сохраняет завершённую S1 в снимке", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const run1 = makeSession("sess-1", iso("10:00"), null, { runId: "run-1" });
    const run2 = makeSession("sess-1", iso("10:00"), null, { runId: "run-2" });
    const runningTask: Task = { ...TASK_ANKI, totalSec: 0, runningSessionId: "sess-1" };
    store.saveHomeOverview(USER_A, [], [runningTask], [withTask(run2, runningTask)]);
    store.saveHomeDay(
      USER_A,
      { from: iso("00:00"), to: "2026-01-16T00:00:00.000Z" },
      false,
      "2026-01-09T00:00:00.000Z",
      "2026-01-16T00:00:00.000Z",
      [withTask(run2, runningTask)],
      [withTask(run2, runningTask)],
      [],
    );

    setOnline(false);
    await store.enqueueStopAll([withTask(run1, runningTask)], iso("10:20"));
    await store.enqueueEdit(run2, runningTask, { note: "Заметка 2" }, { note: iso("10:30") });
    await store.enqueueStopAll([withTask(run2, runningTask)], iso("10:35"));

    const calls: string[] = [];
    const s1Finished = makeSession("sess-1", iso("10:00"), iso("10:20"), { runId: "run-1" });
    const s2Running = makeSession("sess-2", "2026-01-15T10:25:30.000Z", null, { runId: "run-2" });
    const s2Noted = { ...s2Running, note: "Заметка 2" };
    const s2Finished = makeSession("sess-2", "2026-01-15T10:25:30.000Z", iso("10:35"), {
      runId: "run-2",
      note: "Заметка 2",
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);

      if (method === "POST" && url === "/api/sessions/sess-1/stop") {
        return jsonResponse(
          { session: s1Finished, splitSession: s2Running } satisfies SessionChange,
          200,
        );
      }
      if (method === "PATCH" && url === "/api/sessions/sess-2") {
        return jsonResponse({ session: s2Noted } satisfies SessionChange, 200);
      }
      if (method === "POST" && url === "/api/sessions/sess-2/stop") {
        return jsonResponse({ session: s2Finished } satisfies SessionChange, 200);
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);

    expect(calls).toEqual([
      "POST /api/sessions/sess-1/stop",
      "PATCH /api/sessions/sess-2",
      "POST /api/sessions/sess-2/stop",
    ]);
    expect(store.pendingCount).toBe(0);
    expect(store.failedCount).toBe(0);
    expect(store.snapshot?.lastDay?.todaySessions.map((row) => row.id)).toEqual([
      "sess-1",
      "sess-2",
    ]);
    expect(store.snapshot?.tasks[0]?.totalSec).toBe(
      s1Finished.durationSec + s2Finished.durationSec,
    );
  });

  it("8. заблокированная 503 правка заметки не пропускает вперёд более поздний create той же задачи", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const running = makeSession("sess-run", iso("10:00"), null, { runId: "run-1" });
    setOnline(false);
    await store.enqueueEdit(
      running,
      TASK_ANKI,
      { note: "Заметка таймера" },
      { note: iso("10:05") },
    );
    await store.enqueueCreate(TASK_ANKI, {
      startedAt: iso("09:00"),
      endedAt: "2026-01-15T09:59:30.000Z",
      note: "Ручная заметка",
    });

    const calls: string[] = [];
    let patchAttempts = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);

      if (method === "PATCH" && url === "/api/sessions/sess-run") {
        patchAttempts += 1;
        if (patchAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: "internal_error" } }), {
            status: 503,
            headers: { "Content-Type": "application/json", "Retry-After": "1" },
          });
        }
        return jsonResponse(
          { session: { ...running, note: "Заметка таймера" } } satisfies SessionChange,
          200,
        );
      }

      if (method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/sessions`) {
        return jsonResponse(
          {
            session: makeSession("sess-merged", iso("09:00"), null, {
              runId: "run-1",
              note: "Ручная заметка\nЗаметка таймера",
            }),
            mergedSessionIds: ["sess-run"],
          } satisfies SessionChange,
          201,
        );
      }

      throw new Error(`Unexpected ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);
    expect(calls).toEqual(["PATCH /api/sessions/sess-run"]);

    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5_000);
    await syncOnline(store);

    expect(calls).toEqual([
      "PATCH /api/sessions/sess-run",
      "PATCH /api/sessions/sess-run",
      `POST /api/tasks/${TASK_ANKI.id}/sessions`,
    ]);
    expect(store.pendingCount).toBe(0);
  });

  it("9. NetworkError без Retry-After не записывает retryAt в IndexedDB и сразу синхронизируется при переподключении", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    setOnline(false);
    await store.enqueueCreate(TASK_ANKI, {
      startedAt: iso("09:00"),
      endedAt: iso("09:30"),
      note: "Сбой сети",
    });

    globalThis.fetch = vi.fn(() =>
      Promise.reject(new TypeError("Failed to fetch")),
    ) as unknown as typeof globalThis.fetch;

    await syncOnline(store);

    const stored = await listUserQueue(USER_A.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.retryAt).toBeUndefined();

    let delivered = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/sessions`) {
        delivered = true;
        return jsonResponse(
          {
            session: makeSession("sess-ok", iso("09:00"), iso("09:30"), { note: "Сбой сети" }),
          } satisfies SessionChange,
          201,
        );
      }
      throw new Error(`Unexpected ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await syncOnline(store);
    expect(delivered).toBe(true);
    expect(store.pendingCount).toBe(0);
  });

  it("10. useNoteAutosave не переотправляет победившую заметку сервера и очищает liveNotes после 404", async () => {
    vi.useFakeTimers();
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const running = withTask(makeSession("sess-note", iso("10:00"), null, { runId: "run-1" }));
    let patchCalls = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PATCH" && url === "/api/sessions/sess-note") {
        patchCalls += 1;
        if (patchCalls === 1) {
          // Server LWW keeps newer note from another device.
          return jsonResponse(
            { session: { ...running, note: "С другого устройства" } } satisfies SessionChange,
            200,
          );
        }
        return jsonResponse({ error: { code: "not_found", message: "Not found" } }, 404);
      }
      throw new HttpError(404, "not_found");
    }) as unknown as typeof globalThis.fetch;

    const scope = effectScope();
    const autosave = scope.run(() => useNoteAutosave(() => running));
    expect(autosave).toBeDefined();
    if (!autosave) return;

    autosave.note.value = "Черновик";
    await nextTick();
    await vi.advanceTimersByTimeAsync(1_000);
    await nextTick();

    expect(autosave.note.value).toBe("С другого устройства");
    expect(autosave.saved.value).toBe(false);

    // Must not schedule a spurious second PATCH for the server-applied note.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(patchCalls).toBe(1);

    // Non-retryable 404 clears unconfirmed liveNotes draft.
    autosave.note.value = "После удаления";
    await nextTick();
    await vi.advanceTimersByTimeAsync(1_000);
    await nextTick();

    expect(patchCalls).toBe(2);
    expect(store.liveNotes["sess-note"]).toBeUndefined();
    scope.stop();
  });

  it("11. онлайн-остановка при ожидающем StartQueueRecord ставится в очередь и не откатывается реплеем старта", async () => {
    const store = useOfflineStore();
    await store.activateUser(USER_A);

    const running = makeSession("sess-started", iso("10:00"), null, { runId: "run-1" });
    const runningTask: Task = { ...TASK_ANKI, totalSec: 0, runningSessionId: running.id };
    store.saveHomeOverview(USER_A, [], [runningTask], [withTask(running, runningTask)]);

    // Simulates a pending StartQueueRecord whose response was lost and is waiting for Retry-After.
    await store.enqueueStart(runningTask, iso("10:00"), 0, {
      idempotencyKey: "start-key-1",
      retryAt: Date.now() + 5_000,
      attempted: true,
    });

    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (method === "POST" && url === `/api/tasks/${TASK_ANKI.id}/start`) {
        return jsonResponse({ session: running } satisfies SessionChange, 201);
      }
      if (method === "POST" && url === `/api/sessions/${running.id}/stop`) {
        return jsonResponse(
          { session: makeSession(running.id, iso("10:00"), iso("10:20"), { runId: "run-1" }) },
          200,
        );
      }
      throw new Error(`Unexpected ${method} ${url}`);
    }) as unknown as typeof globalThis.fetch;

    await stopTimers([withTask(running, runningTask)]);
    expect(calls).toEqual([]);

    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10_000);
    await syncOnline(store);

    expect(calls).toEqual([
      `POST /api/tasks/${TASK_ANKI.id}/start`,
      `POST /api/sessions/${running.id}/stop`,
    ]);
    expect(store.snapshot?.activeSessions).toEqual([]);
    expect(store.snapshot?.tasks[0]?.runningSessionId).toBeNull();
  });

  it("15. applyConfirmation берёт более свежую длительность из activeSessions, а не из устаревшего weekSessions", () => {
    const staleRunning = withTask(
      makeSession("sess-1", iso("10:00"), null, { durationSec: 100, runId: "run-1" }),
    );
    const freshRunning = withTask(
      makeSession("sess-1", iso("10:00"), null, { durationSec: 400, runId: "run-1" }),
    );
    const stopped = makeSession("sess-1", iso("10:00"), "2026-01-15T10:06:50.000Z", {
      durationSec: 410,
      runId: "run-1",
    });

    const next = applyConfirmation(
      {
        userId: USER_A.id,
        user: USER_A,
        clockOffsetMs: 0,
        projects: [],
        tasks: [{ ...TASK_ANKI, totalSec: 400, runningSessionId: "sess-1" }],
        activeSessions: [freshRunning],
        overviewUpdatedAt: 2_000,
        lastDay: {
          day: { from: iso("00:00"), to: "2026-01-16T00:00:00.000Z" },
          isPast: false,
          from: "2026-01-09T00:00:00.000Z",
          to: "2026-01-16T00:00:00.000Z",
          weekSessions: [staleRunning],
          todaySessions: [staleRunning],
          hiddenGaps: [],
          updatedAt: 1_000,
        },
        taskDetails: {},
        updatedAt: 2_000,
      },
      {
        record: {
          kind: "stop",
          sessionId: "sess-1",
          taskTitle: TASK_ANKI.title,
          projectId: null,
          idempotencyKey: "k-stop",
        },
        change: { session: stopped },
      },
    );

    expect(next.tasks[0]?.totalSec).toBe(410);
  });
});
