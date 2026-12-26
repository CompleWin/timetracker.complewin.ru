<script setup lang="ts">
import { Check, Pencil } from "@lucide/vue";
import {
  elapsedSec,
  formatDuration,
  formatSessionRange,
  formatTime,
  mergeSessionConflict,
  sessionIntersection,
  SESSION_NOTE_MAX_LENGTH,
  type MessageKey,
  type SessionOverlap,
} from "@stt/shared";
import { computed, nextTick, ref, useId, useTemplateRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { isOnline } from "../connection.ts";
import { currentLocale } from "../i18n.ts";
import {
  collectKnownSessions,
  hasKnownOverlap,
  type UnsentItemView,
} from "../offline/projection.ts";
import { StorageWriteError } from "../offline/types.ts";
import type { Resolution } from "../offline/resolution.ts";
import { useServerNow } from "../server-clock.ts";
import { endsAfterStart, type EditedSession } from "../session-form.ts";
import { useOfflineStore } from "../stores/offline.ts";
import UnsentChangeHeader from "./UnsentChangeHeader.vue";
import UnsentManualFields from "./UnsentManualFields.vue";
import UnsentSessionPreview from "./UnsentSessionPreview.vue";
import UnsentTimeline from "./UnsentTimeline.vue";
import AppFormError from "./ui/AppFormError.vue";

type Choice = Exclude<Resolution["kind"], "manual">;
type Option = { value: Choice; label: string; hint?: string; range?: string };
type Interval = SessionOverlap["attempted"];
const props = defineProps<{ item: UnsentItemView; timeZone: string | null }>();
const manual = defineModel<boolean>("manual", { required: true });
const busy = defineModel<boolean>("busy", { required: true });
const { t } = useI18n();
const offline = useOfflineStore();
const now = useServerNow();
const group = useId();
const form = useTemplateRef("form");
const error = ref<MessageKey | null>(null);
const draft = ref<EditedSession | null>(null);
const journal = computed(() => props.item.overlap?.conflictingSession);
const code = computed(() => props.item.record.failure?.code);
const archived = computed(() => code.value === "task_archived");
const canEdit = computed(() => !!journal.value || code.value === "validation_error");
const merged = computed(() => journal.value && mergeSessionConflict(props.item, journal.value));
const validDraft = computed(
  () => manual.value && draft.value !== null && endsAfterStart(draft.value),
);
const device = computed(() => (validDraft.value && draft.value ? draft.value : props.item));
const intersection = computed(() => {
  if (!journal.value) return null;
  if (manual.value && !validDraft.value) return null;
  return sessionIntersection(device.value, journal.value);
});

function range(interval: Interval): string {
  const { startedAt, endedAt } = interval;
  return endedAt === null
    ? t("sessions.runningRange", {
        start: formatTime(startedAt, props.timeZone),
        running: t("unsent.running"),
      })
    : formatSessionRange(startedAt, endedAt, props.timeZone, currentLocale());
}

const duration = computed(() => {
  const common = intersection.value;
  if (!common || common.endedAt === null) return "";
  const seconds = elapsedSec(common.startedAt, Date.parse(common.endedAt));
  return seconds < 60 ? t("unsent.seconds", { seconds }) : formatDuration(seconds, currentLocale());
});
const reason = computed(() => {
  const common = intersection.value;
  if (!common) return manual.value ? "" : t(props.item.reasonKey);
  if (device.value.endedAt === null || journal.value?.endedAt === null)
    return t("unsent.overlapSince", { start: formatTime(common.startedAt, props.timeZone) });
  return t("unsent.overlap", { duration: duration.value, range: range(common) });
});

const options = computed<Option[]>(() => {
  const item = props.item;
  // Queues saved by older clients need a fresh response before a PATCH can target the conflict.
  if (journal.value && merged.value && item.record.failure?.sessionId) {
    const logged = journal.value;
    const both = item.note && logged.note && item.note !== logged.note;
    return [
      {
        value: "merge",
        label: t("unsent.merge"),
        hint: both ? t("unsent.bothNotes") : merged.value.note || t("sessions.noNote"),
        range: range(merged.value),
      },
      {
        value: "device",
        label: t("unsent.device"),
        hint: item.note || t("sessions.noNote"),
        range: range(item),
      },
      {
        value: "discard",
        label: t("unsent.journal"),
        hint: logged.note || t("sessions.noNote"),
        range: range(logged),
      },
    ];
  }
  if (archived.value)
    return [
      {
        value: "restore",
        label: t("unsent.restore"),
        hint: t("unsent.restoreHint", { range: range(item) }),
      },
      { value: "discard", label: t("unsent.discardOption"), hint: t("unsent.discardHint") },
    ];
  if (code.value === "not_found" || code.value === "validation_error") return [];
  return [
    { value: "retry", label: t("unsent.retry") },
    { value: "discard", label: t("unsent.discardOption") },
  ];
});
const choice = ref<Choice>(options.value[0]?.value ?? "discard");
const selected = computed(() => options.value.find((option) => option.value === choice.value));
const primary = computed(() => {
  if (manual.value)
    return draft.value ? t("unsent.save", { range: range(draft.value) }) : t("form.save");
  if (selected.value?.range)
    return t(choice.value === "merge" ? "unsent.save" : "unsent.keep", {
      range: selected.value.range,
    });
  if (choice.value === "restore") return t("unsent.restoreSave");
  if (choice.value === "retry") return t("unsent.retry");
  return t("unsent.discard");
});

const validation = computed(() => {
  if (!manual.value) {
    if (
      choice.value === "merge" &&
      merged.value &&
      merged.value.note.length > SESSION_NOTE_MAX_LENGTH
    ) {
      return t("unsent.error.noteLength", { limit: SESSION_NOTE_MAX_LENGTH });
    }
    return "";
  }
  const value = draft.value;
  if (!value) return "";
  if (!endsAfterStart(value)) return t("sessions.error.endNotAfterStart");
  const nowMs = now.value;
  if (
    Date.parse(value.startedAt) > nowMs ||
    (value.endedAt !== null && Date.parse(value.endedAt) > nowMs)
  )
    return t("sessions.error.future");
  if (intersection.value) return "";
  const { taskId, record } = props.item;
  const conflictId = record.failure?.sessionId;
  const snapshot = offline.snapshot;
  const sessions = collectKnownSessions(
    snapshot,
    snapshot?.lastDay?.weekSessions ?? [],
    snapshot?.lastDay?.todaySessions ?? [],
    snapshot?.activeSessions ?? [],
    offline.records,
    offline.tasksById,
    nowMs,
  ).filter((session) => session.id !== conflictId);
  if (
    hasKnownOverlap(
      sessions,
      taskId,
      value.startedAt,
      value.endedAt,
      "sessionId" in record ? record.sessionId : undefined,
    )
  ) {
    return t("sessions.error.overlap");
  }
  return "";
});
const disabled = computed(
  () =>
    busy.value ||
    !!validation.value ||
    (manual.value
      ? !draft.value || !!intersection.value
      : (choice.value === "restore" || choice.value === "retry") && !isOnline.value),
);

watch([code, options], ([nextCode, nextOptions], [prevCode]) => {
  if (nextCode !== prevCode || !nextOptions.some((option) => option.value === choice.value)) {
    choice.value = nextOptions[0]?.value ?? "discard";
    error.value = null;
  }
});
watch(manual, async () => {
  draft.value = manual.value ? props.item : null;
  error.value = null;
  await nextTick();
  form.value
    ?.querySelector<HTMLElement>(manual.value ? "input" : "input:checked, button:not(:disabled)")
    ?.focus({ preventScroll: true });
});
async function submit() {
  if (disabled.value) return;
  busy.value = true;
  error.value = null;
  try {
    await offline.resolveFailedRecord(
      props.item,
      manual.value && draft.value
        ? { kind: "manual", session: draft.value }
        : { kind: choice.value },
    );
  } catch (cause) {
    error.value =
      cause instanceof StorageWriteError ? "offline.storageError" : "unsent.error.restore";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form ref="form" class="flex flex-col gap-4 md:gap-[18px]" @submit.prevent="submit">
    <UnsentChangeHeader :item :time-zone :manual :reason :clear="!disabled" />
    <UnsentTimeline
      v-if="journal"
      :device
      :original="item"
      :journal
      :intersection
      :duration
      :time-zone
    />
    <UnsentSessionPreview v-else-if="!manual" :range="range(item)" :note="item.note" />
    <UnsentManualFields v-if="manual" v-model="draft" :initial="item" :journal :time-zone />
    <fieldset
      v-else-if="options.length"
      :disabled="busy"
      class="min-w-0 divide-y divide-line/40 overflow-hidden rounded-panel border border-line bg-surface-island"
    >
      <legend class="sr-only">{{ t("unsent.title") }}</legend>
      <label
        v-for="option in options"
        :key="option.value"
        class="flex min-h-[62px] cursor-pointer items-center gap-2.5 px-3 py-2.5 transition-colors duration-150 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary has-[:focus-visible]:ring-inset md:min-h-[66px] md:gap-3 md:px-4"
        :class="
          choice === option.value ? 'bg-primary-soft/45 text-primary-ink' : 'hover:bg-surface-muted'
        "
      >
        <input
          v-model="choice"
          type="radio"
          :name="group"
          :value="option.value"
          class="sr-only"
          :aria-label="option.label"
          :aria-describedby="
            option.range
              ? group + option.value + ' ' + group + option.value + '-range'
              : option.hint
                ? group + option.value
                : undefined
          "
        />
        <span
          aria-hidden="true"
          class="flex size-5 flex-none items-center justify-center rounded-full"
          :class="
            choice === option.value ? 'bg-primary text-white' : 'border-[1.5px] border-line-strong'
          "
        >
          <Check v-if="choice === option.value" :size="13" :stroke-width="3" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block text-small leading-5 font-semibold wrap-anywhere md:text-body">{{
            option.label
          }}</span>
          <span
            v-if="option.hint"
            :id="group + option.value"
            class="block text-meta leading-5 wrap-anywhere whitespace-pre-wrap"
            :class="choice === option.value ? 'text-primary' : 'text-fg-subtle'"
            v-text="option.hint"
          />
        </span>
        <span
          v-if="option.range"
          :id="group + option.value + '-range'"
          class="max-w-[40%] text-right font-code text-meta font-bold wrap-anywhere md:text-body"
          >{{ option.range }}</span
        >
      </label>
    </fieldset>
    <AppFormError v-if="validation || error" placement="form">{{
      validation || (error && t(error))
    }}</AppFormError>
    <div
      class="mt-0.5 flex flex-col-reverse gap-2 md:mt-1 md:flex-row md:items-center md:justify-end md:gap-3"
    >
      <button
        v-if="manual"
        type="button"
        class="hidden h-[42px] cursor-pointer rounded-full bg-surface-page px-5 text-small font-semibold transition-colors duration-150 hover:bg-surface-active disabled:cursor-not-allowed disabled:opacity-50 md:block"
        :disabled="busy"
        @click="manual = false"
      >
        {{ t("dialog.cancel") }}
      </button>
      <button
        v-else-if="canEdit"
        type="button"
        class="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-full bg-surface-page px-2 text-small font-semibold transition-colors duration-150 hover:bg-surface-active disabled:cursor-not-allowed disabled:opacity-50 md:mr-auto md:min-h-[42px] md:bg-transparent md:hover:bg-surface-page"
        :disabled="busy"
        @click="manual = true"
      >
        <Pencil :size="15" aria-hidden="true" /><span class="hidden md:inline">{{
          t("unsent.manual")
        }}</span
        ><span class="md:hidden">{{ t("unsent.manualMobile") }}</span>
      </button>
      <button
        type="submit"
        class="min-h-12 cursor-pointer rounded-full bg-primary px-5 py-2 text-body font-semibold text-white transition-colors duration-150 hover:bg-primary-hover disabled:cursor-not-allowed disabled:bg-surface-active disabled:text-fg-faint md:min-h-[42px] md:text-small"
        :disabled
      >
        {{ primary }}
      </button>
    </div>
  </form>
</template>
