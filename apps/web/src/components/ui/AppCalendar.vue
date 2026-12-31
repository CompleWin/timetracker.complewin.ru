<script setup lang="ts">
import { ChevronLeft, ChevronRight } from "@lucide/vue";
import {
  calendarMonth,
  calendarWeek,
  formatMonthYear,
  formatWeekdayDate,
  formatWeekdayShort,
  type DayRange,
} from "@stt/shared";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { currentLocale } from "../../i18n.ts";
import AppIconButton from "./AppIconButton.vue";

const props = defineProps<{
  anchor: string;
  start: string;
  end?: string;
  today: string;
  timeZone: string | null;
}>();
const emit = defineEmits<{ select: [day: DayRange]; resize: [] }>();
const { t } = useI18n();
const anchor = ref(props.anchor);
const monthOffset = ref(0);
const month = computed(() => calendarMonth(anchor.value, props.timeZone, monthOffset.value));
const monthLabel = computed(() => formatMonthYear(month.value.start, null, currentLocale()));
const weekdays = computed(() =>
  calendarWeek(month.value.start, null).map(({ date }) =>
    formatWeekdayShort(date, null, currentLocale()),
  ),
);
const days = computed(() => {
  const locale = currentLocale();
  return month.value.days.map(
    (day) =>
      day && {
        date: day.date,
        number: Number(day.date.slice(8, 10)),
        range: day.range,
        label: formatWeekdayDate(day.date, null, locale),
        selected: day.date === props.start || day.date === props.end,
        between: props.end && day.date > props.start && day.date < props.end,
        today: day.date === props.today,
        future: day.date > props.today,
      },
  );
});
const canGoNext = computed(() => days.value.every((day) => !day?.today && !day?.future));

watch(monthOffset, () => emit("resize"), { flush: "post" });

function showMonth(iso: string): void {
  anchor.value = iso;
  monthOffset.value = 0;
}
defineExpose({ showMonth });
</script>

<template>
  <div role="region" :aria-label="t('calendar.title')">
    <div class="mb-2 flex items-center justify-between gap-2">
      <AppIconButton size="sm" :label="t('calendar.previousMonth')" @click="monthOffset--">
        <ChevronLeft :size="17" aria-hidden="true" />
      </AppIconButton>
      <span class="text-small font-semibold" aria-live="polite">{{ monthLabel }}</span>
      <AppIconButton
        size="sm"
        :label="t('calendar.nextMonth')"
        :disabled="!canGoNext"
        @click="monthOffset++"
      >
        <ChevronRight :size="17" aria-hidden="true" />
      </AppIconButton>
    </div>
    <div class="grid grid-cols-7 gap-y-1">
      <span
        v-for="weekday in weekdays"
        :key="weekday"
        aria-hidden="true"
        class="pb-1 text-center text-meta text-fg-subtle"
      >
        {{ weekday }}
      </span>
      <template v-for="(day, index) in days" :key="index">
        <button
          v-if="day"
          type="button"
          :aria-label="day.label"
          :aria-pressed="day.selected"
          :aria-current="day.today ? 'date' : undefined"
          :disabled="day.future || day.range === null"
          class="group relative grid h-10 w-full min-w-10 place-items-center max-md:h-11 max-md:min-w-11 cursor-pointer rounded-full text-small font-semibold disabled:cursor-not-allowed disabled:opacity-50"
          :class="[
            day.selected
              ? 'focus-visible:outline-none'
              : 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
            { 'bg-primary-soft rounded-none!': day.between },
          ]"
          @click="day.range && emit('select', day.range)"
        >
          <span
            v-if="end && start < end && day.selected"
            aria-hidden="true"
            class="absolute inset-x-0 h-full bg-primary-soft"
            :class="{ 'left-1/2!': day.date === start, 'right-1/2!': day.date === end }"
          />
          <span
            class="relative grid place-items-center rounded-full"
            :class="[
              end === undefined ? 'size-10 max-md:size-11' : 'size-9',
              {
                'bg-primary text-white group-focus-visible:outline-2 group-focus-visible:-outline-offset-4 group-focus-visible:outline-white':
                  day.selected,
                'border-2 border-primary text-primary': day.today && !day.selected,
                'border border-line-strong text-fg hover:bg-surface-active':
                  !day.today && !day.selected,
              },
            ]"
          >
            {{ day.number }}</span
          >
        </button>
        <span v-else aria-hidden="true"></span>
      </template>
    </div>
  </div>
</template>
