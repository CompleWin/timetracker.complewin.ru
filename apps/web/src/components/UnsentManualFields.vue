<script setup lang="ts">
import { Clock } from "@lucide/vue";
import { SESSION_NOTE_MAX_LENGTH, toDateTimeLocal, type SessionOverlap } from "@stt/shared";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { serverNowMs } from "../server-clock.ts";
import { editedTime, type EditedSession } from "../session-form.ts";

const props = defineProps<{
  initial: EditedSession;
  journal?: SessionOverlap["conflictingSession"];
  timeZone: string | null;
}>();
const edit = defineModel<EditedSession | null>({ required: true });
const { t } = useI18n();
const startValue = toDateTimeLocal(props.initial.startedAt, props.timeZone);
const endValue = props.initial.endedAt && toDateTimeLocal(props.initial.endedAt, props.timeZone);
const date = startValue.split("T")[0];
const todayDate = toDateTimeLocal(new Date(serverNowMs()).toISOString(), props.timeZone).split(
  "T",
)[0];
const journalDates = props.journal
  ? [props.journal.startedAt, props.journal.endedAt]
      .filter((value): value is string => value !== null)
      .map((value) => toDateTimeLocal(value, props.timeZone).split("T")[0])
  : [];
const withDates =
  (date !== undefined && todayDate !== undefined && date > todayDate) ||
  (endValue !== null && endValue.split("T")[0] !== date) ||
  (endValue === null && date !== todayDate) ||
  journalDates.some((other) => other !== date);
const fields = ref([
  { key: "start", label: "sessions.start", value: withDates ? startValue : startValue.slice(11) },
  {
    key: "end",
    label: "sessions.end",
    value: endValue === null ? "" : withDates ? endValue : endValue.slice(11),
  },
] as const);
const note = ref(props.initial.note);

function time(value: string, original: string | null) {
  return editedTime(withDates ? value : date + "T" + value, original, props.timeZone);
}

const draft = computed(() => {
  const [start, end] = fields.value;
  if (!start.value || (!end.value && props.initial.endedAt !== null)) return null;
  return {
    startedAt: time(start.value, props.initial.startedAt),
    endedAt: end.value ? time(end.value, props.initial.endedAt) : null,
    note: note.value,
  };
});
watch(draft, (next) => {
  edit.value = next;
});
</script>

<template>
  <div class="grid gap-3" :class="withDates ? 'grid-cols-1' : 'grid-cols-2'">
    <label v-for="field in fields" :key="field.key" class="min-w-0">
      <span class="mb-2 block text-caps text-fg-subtle uppercase">{{ t(field.label) }}</span>
      <span class="relative block">
        <input
          v-model="field.value"
          :type="withDates ? 'datetime-local' : 'time'"
          class="h-[46px] w-full min-w-0 rounded-field border border-line-strong bg-surface-muted px-3 font-code text-input font-bold focus:border-primary"
          :class="{
            'pr-10 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:right-2 [&::-webkit-calendar-picker-indicator]:size-6 [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0':
              !withDates,
          }"
          :required="field.key === 'start' || initial.endedAt !== null"
        />
        <Clock
          v-if="!withDates"
          :size="17"
          class="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-fg-subtle"
          aria-hidden="true"
        />
      </span>
    </label>
  </div>
  <label class="block">
    <span class="mb-2 block text-caps text-fg-subtle uppercase">{{ t("sessions.note") }}</span>
    <textarea
      v-model="note"
      :maxlength="SESSION_NOTE_MAX_LENGTH"
      rows="1"
      :placeholder="t('sessions.notePlaceholder')"
      class="field-sizing-content block max-h-40 min-h-[46px] w-full resize-none rounded-field border border-line-strong bg-surface-muted px-3 py-2.5 text-input focus:border-primary"
    />
  </label>
</template>
