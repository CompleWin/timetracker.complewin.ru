import type { SessionWithTask } from "@stt/shared";
import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import * as api from "./api.ts";
import { isOnline } from "./connection.ts";
import { isLocalId, StorageWriteError } from "./offline/types.ts";
import { serverNowMs } from "./server-clock.ts";
import { useOfflineStore } from "./stores/offline.ts";

const SAVE_DELAY_MS = 1000;

export type NoteAutosave = {
  note: Ref<string>;
  saved: Ref<boolean>;
  flush: () => Promise<void>;
  sync: (text: string) => void;
  revert: () => void;
};

export function useNoteAutosave(getSession: () => SessionWithTask): NoteAutosave {
  const offline = useOfflineStore();
  const initial = getSession();
  const note = ref(initial.note);
  const saved = ref(false);
  let savedText = initial.note;
  let pendingSave: ReturnType<typeof setTimeout> | undefined;
  let inFlightCount = 0;
  let editedAt: string;
  let pendingAtInput = false;

  const unregister = offline.registerNoteFlusher(initial.id, flush);

  watch(note, (text) => {
    const session = getSession();
    saved.value = false;
    clearTimeout(pendingSave);
    if (
      text === savedText &&
      (inFlightCount === 0 || offline.liveNotes[session.id]?.confirmed === true) &&
      offline.liveNotes[session.id]?.confirmed !== false
    ) {
      pendingSave = undefined;
      return;
    }
    editedAt = new Date(serverNowMs()).toISOString();
    // The merge may finish during the debounce and unmount this timer.
    pendingAtInput = offline.hasPendingSessionChange(session.taskId, session.id);
    offline.setLiveNote(session.id, text);
    pendingSave = setTimeout(() => {
      void save();
    }, SAVE_DELAY_MS);
  });

  onBeforeUnmount(() => {
    unregister();
    void flush();
  });

  function flush(): Promise<void> {
    if (pendingSave === undefined) return Promise.resolve();
    clearTimeout(pendingSave);
    pendingSave = undefined;
    return save();
  }

  function sync(text: string): void {
    const session = getSession();
    if (
      pendingSave !== undefined ||
      inFlightCount > 0 ||
      offline.liveNotes[session.id] !== undefined ||
      text === savedText
    ) {
      return;
    }
    savedText = text;
    note.value = text;
  }

  function revert(): void {
    const session = getSession();
    if (
      pendingSave !== undefined ||
      inFlightCount > 0 ||
      offline.liveNotes[session.id] !== undefined
    ) {
      return;
    }
    note.value = savedText;
  }

  async function save(): Promise<void> {
    pendingSave = undefined;
    const session = getSession();
    const text = note.value;
    const sentEditedAt = editedAt;
    const draft = offline.liveNotes[session.id];
    const userId = offline.ownerUserId;
    if (userId === null) return;
    const idempotencyKey = crypto.randomUUID();
    const isCurrentDraft = () =>
      offline.ownerUserId === userId &&
      offline.liveNotes[session.id] === draft &&
      note.value === text;

    async function saveOffline(retryAt?: number): Promise<void> {
      if (offline.ownerUserId !== userId) return;
      try {
        await offline.enqueueEdit(
          session,
          session.task,
          { note: text },
          { note: sentEditedAt },
          idempotencyKey,
          retryAt,
        );
        if (isCurrentDraft()) {
          savedText = text;
          saved.value = false;
          offline.setLiveNote(session.id, null);
        }
      } catch (error) {
        if (error instanceof StorageWriteError && offline.ownerUserId === userId) {
          offline.reportStorageError();
          if (isCurrentDraft()) {
            offline.setLiveNote(session.id, null);
            saved.value = false;
          }
        }
      }
    }

    inFlightCount += 1;
    try {
      if (
        !isOnline.value ||
        isLocalId(session.id) ||
        pendingAtInput ||
        offline.hasPendingSessionChange(session.taskId, session.id)
      ) {
        await saveOffline();
        return;
      }
      try {
        const change = await api.updateSession(
          session.id,
          { note: text, fieldEditedAt: { note: sentEditedAt } },
          { idempotencyKey },
        );
        const { session: updated } = change;
        if (isCurrentDraft()) {
          savedText = updated.note;
          offline.confirmLiveNote(session.id, updated.note);
          note.value = updated.note;
          saved.value = updated.note === text;
        }
        await offline.confirmDirectChange({
          record: {
            kind: "edit",
            sessionId: session.id,
            taskTitle: session.task.title,
            projectId: session.task.projectId,
            idempotencyKey,
          },
          change,
        });
      } catch (error) {
        if (api.isRetryableError(error)) {
          await saveOffline(api.retryAt(error));
        } else if (isCurrentDraft()) {
          offline.setLiveNote(session.id, null);
          saved.value = false;
        }
      }
    } finally {
      inFlightCount -= 1;
    }
  }

  return { note, saved, flush, sync, revert };
}
