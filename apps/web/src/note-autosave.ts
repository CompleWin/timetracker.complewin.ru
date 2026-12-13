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
};

export function useNoteAutosave(getSession: () => SessionWithTask): NoteAutosave {
  const offline = useOfflineStore();
  const initial = getSession();
  const note = ref(initial.note);
  const saved = ref(false);
  let savedText = initial.note;
  let pendingSave: ReturnType<typeof setTimeout> | undefined;
  let inFlightCount = 0;

  const unregister = offline.registerNoteFlusher(initial.id, flush);

  watch(note, (text) => {
    const session = getSession();
    saved.value = false;
    clearTimeout(pendingSave);
    if (text === savedText) {
      pendingSave = undefined;
      if (inFlightCount === 0 && !offline.hasPendingNote(session.id)) {
        offline.setLiveNote(session.id, null);
      }
      return;
    }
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
      offline.hasPendingNote(session.id) ||
      offline.liveNotes[session.id] !== undefined ||
      text === savedText
    ) {
      return;
    }
    savedText = text;
    note.value = text;
  }

  async function save(): Promise<void> {
    pendingSave = undefined;
    const session = getSession();
    const text = note.value;
    if (text === savedText && !offline.hasPendingNote(session.id)) return;
    const editedAt = new Date(serverNowMs()).toISOString();
    const idempotencyKey = crypto.randomUUID();
    inFlightCount += 1;
    try {
      if (!isOnline.value || isLocalId(session.id) || offline.hasPendingNote(session.id)) {
        await enqueueOfflineNote(session, text, editedAt, idempotencyKey);
        return;
      }
      try {
        await api.updateSession(
          session.id,
          { note: text, fieldEditedAt: { note: editedAt } },
          { idempotencyKey },
        );
        savedText = text;
        if (note.value === text) {
          offline.setLiveNote(session.id, null);
          saved.value = true;
        }
      } catch (error) {
        if (isRetryableError(error)) {
          await enqueueOfflineNote(session, text, editedAt, idempotencyKey);
        }
      }
    } finally {
      inFlightCount -= 1;
    }
  }

  async function enqueueOfflineNote(
    session: SessionWithTask,
    text: string,
    editedAt: string,
    idempotencyKey: string,
  ): Promise<void> {
    try {
      await offline.enqueueEdit(
        session,
        session.task,
        { note: text },
        { note: editedAt },
        idempotencyKey,
      );
      savedText = text;
      saved.value = false;
      if (note.value === text) offline.setLiveNote(session.id, null);
    } catch (error) {
      if (error instanceof StorageWriteError) {
        offline.reportStorageError();
        saved.value = false;
      }
    }
  }

  return { note, saved, flush, sync };
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof api.NetworkError) return true;
  return error instanceof api.HttpError && (error.status === 429 || error.status >= 500);
}
