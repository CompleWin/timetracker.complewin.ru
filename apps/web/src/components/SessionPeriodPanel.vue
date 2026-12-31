<script setup lang="ts">
import { Clock, X } from "@lucide/vue";
import { formatDate, fromDateTimeLocal, toDateTimeLocal, type DayRange } from "@stt/shared";
import { computed, onMounted, reactive, ref, useId, useTemplateRef } from "vue";
import { useI18n } from "vue-i18n";
import { currentLocale } from "../i18n.ts";
import { serverNowMs, useServerNow } from "../server-clock.ts";
import { editedTime, periodDuration, type SessionPeriod } from "../session-form.ts";
import AppButton from "./ui/AppButton.vue";
import AppCalendar from "./ui/AppCalendar.vue";
import AppFormError from "./ui/AppFormError.vue";
import AppIconButton from "./ui/AppIconButton.vue";

export type Boundary = "start" | "end";
type DraftTime = { date: string; time: string; nowIso?: string };

const props = defineProps<{
  period: SessionPeriod;
  initialDay: string;
  initialBoundary: Boundary;
  running: boolean;
  timeZone: string | null;
}>();
const emit = defineEmits<{ close: []; apply: [period: SessionPeriod] }>();
const { t } = useI18n();
const now = useServerNow();
const today = computed(() => localDate(new Date(now.value).toISOString()));
const calendar = useTemplateRef("calendar");
const title = useTemplateRef("title");
const boundaries = ["start", "end"] as const;
const fieldId = useId();
const active = ref(props.initialBoundary);
const draft = reactive({
  start: split(props.period.startedAt, localDate(props.initialDay)),
  end: split(props.period.endedAt, props.running ? "" : localDate(props.initialDay)),
});
const initialMonth = monthAnchorFor(draft[active.value].date);
const current = computed(() => draft[active.value]);
const values = computed(() => ({
  startedAt: timestamp("start", props.period.startedAt),
  endedAt: timestamp("end", props.period.endedAt),
}));
const error = computed(() => {
  const { startedAt, endedAt } = values.value;
  if (
    (startedAt && Date.parse(startedAt) > now.value) ||
    (endedAt && Date.parse(endedAt) > now.value)
  )
    return "sessions.error.future";
  if (startedAt && endedAt && Date.parse(endedAt) <= Date.parse(startedAt))
    return "sessions.error.endNotAfterStart";
  if ((!startedAt && draft.start.time.length === 5) || (!endedAt && draft.end.time.length === 5))
    return "sessions.error.localTime";
  return null;
});
const valid = computed(
  () =>
    !error.value &&
    values.value.startedAt !== null &&
    (values.value.endedAt !== null || (props.running && !draft.end.time && !draft.end.date)),
);
const duration = computed(() => (valid.value ? periodDuration(values.value) : null));
const activeTime = computed(() =>
  active.value === "start" ? values.value.startedAt : values.value.endedAt,
);

onMounted(() => title.value?.focus({ preventScroll: true }));

function localDate(iso: string): string {
  return toDateTimeLocal(iso, props.timeZone).slice(0, 10);
}

function split(iso: string | null, fallback = ""): DraftTime {
  if (!iso) return { date: fallback, time: "" };
  const local = toDateTimeLocal(iso, props.timeZone);
  return { date: local.slice(0, 10), time: local.slice(11) };
}

function timestamp(key: Boundary, original: string | null): string | null {
  const { date, time, nowIso } = draft[key];
  if (!date || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const value = `${date}T${time}`;
  const iso = editedTime(value, nowIso ?? original, props.timeZone);
  return toDateTimeLocal(iso, props.timeZone) === value ? iso : null;
}

function monthAnchorFor(selected: string): string {
  const date = selected || draft.start.date;
  return fromDateTimeLocal(`${date > today.value ? today.value : date}T12:00`, props.timeZone);
}

function activate(key: Boundary): void {
  active.value = key;
  calendar.value?.showMonth(monthAnchorFor(current.value.date));
}

function select(day: DayRange): void {
  const date = localDate(day.from);
  if (active.value === "start" && draft.start.date === draft.end.date) draft.end.date = date;
  current.value.date = date;
  active.value = "end";
}

function inputTime(key: Boundary, event: Event): void {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const value = input.value
    .replace(/[^0-9:]/g, "")
    .replace(/^(\d{2})(\d)/, "$1:$2")
    .slice(0, 5);
  if (value !== input.value) input.value = value;
  delete draft[key].nowIso;
  draft[key].time = value;
  if (value && !draft[key].date) draft[key].date = draft.start.date;
}

function setNow(): void {
  now.value = serverNowMs();
  const iso = new Date(now.value).toISOString();
  draft[active.value] = { ...split(iso), nowIso: iso };
  activate(active.value);
}

function step(minutes: number): void {
  if (!activeTime.value) return;
  const ms = Date.parse(activeTime.value) + minutes * 60_000;
  draft[active.value] = split(new Date(ms).toISOString());
  activate(active.value);
}
</script>

<template>
  <section
    :aria-label="t('sessions.period')"
    class="flex max-h-[calc(100dvh-32px)] w-[358px] max-w-full flex-col gap-3 overflow-auto rounded-island border border-line bg-surface-island p-[18px] shadow-modal md:w-[354px] md:px-6 md:pt-5 md:pb-6"
  >
    <div class="flex items-center gap-3">
      <h3 ref="title" tabindex="-1" class="text-title font-extrabold outline-none">
        {{ t("sessions.period") }}
      </h3>
      <span
        v-if="duration"
        aria-live="polite"
        class="rounded-full bg-primary-soft px-2.5 py-1 text-meta font-semibold text-primary-ink"
        >{{ duration }}</span
      >
      <AppIconButton
        size="sm"
        class="ml-auto bg-surface-page"
        :label="t('dialog.close')"
        @click="emit('close')"
        ><X :size="17" aria-hidden="true"
      /></AppIconButton>
    </div>
    <AppCalendar
      ref="calendar"
      :anchor="initialMonth"
      :start="draft.start.date"
      :end="draft.end.date"
      :today
      :time-zone
      @select="select"
    />
    <div class="grid grid-cols-2 gap-3 border-t border-line pt-3">
      <div
        v-for="key in boundaries"
        :key="key"
        role="group"
        :aria-label="t(`sessions.${key}`)"
        class="relative rounded-field border text-center"
        :class="
          active === key
            ? 'border-primary bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary'
            : 'border-line-strong'
        "
      >
        <label
          :for="fieldId + key"
          class="pointer-events-none absolute inset-x-0 top-2 text-caps uppercase"
          :class="active === key ? 'font-semibold' : 'text-fg-subtle'"
          >{{ t(`sessions.${key}`) }}</label
        >
        <button
          type="button"
          class="h-14 w-full cursor-pointer rounded-field pt-4 font-code text-small"
          :aria-pressed="active === key"
          @click="activate(key)"
        >
          {{
            draft[key].date
              ? formatDate(draft[key].date, null, currentLocale())
              : t("sessions.running")
          }}
        </button>
        <input
          :id="fieldId + key"
          type="text"
          inputmode="numeric"
          autocomplete="off"
          maxlength="5"
          class="h-12 w-[86%] border-t border-line text-center font-code text-h3 font-bold focus-visible:border-primary placeholder:text-fg-faint"
          :placeholder="t('sessions.timePlaceholder')"
          :value="draft[key].time"
          @focus="activate(key)"
          @input="inputTime(key, $event)"
        />
      </div>
    </div>
    <AppFormError v-if="error">{{ t(error) }}</AppFormError>
    <div class="flex items-center justify-between">
      <AppButton
        variant="quiet-accent"
        size="sm"
        class="min-h-[46px] min-w-[84px] border border-line-strong"
        :disabled="!activeTime"
        @click="step(-5)"
        >{{ t("sessions.minusFive") }}</AppButton
      >
      <AppButton variant="quiet-accent" size="sm" @click="setNow"
        ><Clock :size="15" aria-hidden="true" />{{ t("sessions.now") }}</AppButton
      >
      <AppButton
        variant="quiet-accent"
        size="sm"
        class="min-h-[46px] min-w-[84px] border border-line-strong"
        :disabled="!activeTime"
        @click="step(5)"
        >{{ t("sessions.plusFive") }}</AppButton
      >
    </div>
    <AppButton
      v-if="running && (draft.end.date || draft.end.time)"
      variant="quiet-accent"
      @click="draft.end = split(null)"
      >{{ t("sessions.clear") }}</AppButton
    >
    <AppButton width="full" class="mt-1" :disabled="!valid" @click="emit('apply', values)">{{
      t("sessions.done")
    }}</AppButton>
  </section>
</template>
