<script setup lang="ts">
import { Calendar, ChevronDown } from "@lucide/vue";
import { formatWeekdayDate, toDateTimeLocal, type DayRange } from "@stt/shared";
import { computed, nextTick, ref, useId, useTemplateRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { currentLocale } from "../i18n.ts";
import AppButton from "./ui/AppButton.vue";
import AppCalendar from "./ui/AppCalendar.vue";

const props = defineProps<{
  selected: DayRange;
  today: DayRange;
  timeZone: string | null;
}>();
const emit = defineEmits<{ select: [day: DayRange] }>();

const { t } = useI18n();
const calendarId = useId();
const root = useTemplateRef("root");
const panel = useTemplateRef("panel");
const isOpen = ref(false);

const dateLabel = computed(() =>
  formatWeekdayDate(props.selected.from, props.timeZone, currentLocale()),
);
const selectedDayNumber = computed(() =>
  Number(toDateTimeLocal(props.selected.from, props.timeZone).slice(8, 10)),
);
watch(isOpen, (open, _, onCleanup) => {
  if (!open) return;
  document.addEventListener("click", dismissOutside, true);
  document.addEventListener("keydown", dismissOnEscape, true);
  onCleanup(() => {
    document.removeEventListener("click", dismissOutside, true);
    document.removeEventListener("keydown", dismissOnEscape, true);
  });
});

watch(panel, (element) => element?.scrollIntoView({ block: "nearest" }), {
  flush: "post",
});

async function toggle(): Promise<void> {
  if (isOpen.value) {
    closeAndFocus();
    return;
  }
  isOpen.value = true;
  await nextTick();
  panel.value?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus({
    preventScroll: true,
  });
}

function closeAndFocus(): void {
  isOpen.value = false;
  root.value?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
}

function choose(day: DayRange): void {
  closeAndFocus();
  emit("select", day);
}

function dismissOutside(event: MouseEvent): void {
  if (event.target instanceof Node && !root.value?.contains(event.target)) isOpen.value = false;
}

function dismissOnEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  closeAndFocus();
}
</script>

<template>
  <div ref="root">
    <AppButton
      variant="quiet"
      size="xs"
      class="max-md:size-11 max-md:p-0"
      :aria-label="t('timeline.pickDay', { date: dateLabel })"
      :aria-expanded="isOpen"
      :aria-controls="isOpen ? calendarId : undefined"
      @click="toggle"
    >
      <span class="relative size-8 md:hidden" aria-hidden="true">
        <Calendar :size="32" absolute-stroke-width />
        <span
          class="absolute inset-x-0 top-3.5 bottom-1 grid place-items-center leading-none font-semibold"
        >
          {{ selectedDayNumber }}
        </span>
      </span>
      <span class="max-md:hidden">{{ dateLabel }}</span>
      <ChevronDown :size="15" class="max-md:hidden" aria-hidden="true" />
    </AppButton>
    <div
      v-if="isOpen"
      :id="calendarId"
      ref="panel"
      class="absolute top-full left-0 z-30 mt-1 w-max max-w-[calc(100vw-32px)] rounded-panel border border-line bg-surface-island p-3 shadow-popover"
    >
      <AppCalendar
        :anchor="selected.from"
        :start="toDateTimeLocal(selected.from, timeZone).slice(0, 10)"
        :today="toDateTimeLocal(today.from, timeZone).slice(0, 10)"
        :time-zone
        @select="choose"
        @resize="panel?.scrollIntoView({ block: 'nearest' })"
      />
    </div>
  </div>
</template>
