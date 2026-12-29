<script setup lang="ts">
import { elapsedSec, formatDuration, formatTime, type SessionOverlap } from "@stt/shared";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { currentLocale } from "../i18n.ts";
import { useServerNow } from "../server-clock.ts";

type Interval = SessionOverlap["attempted"];
const props = defineProps<{
  device: Interval;
  original: Interval;
  journal: Interval;
  intersection: Interval | null;
  duration: string;
  timeZone: string | null;
}>();
const { t } = useI18n();
const now = useServerNow();

const scale = computed(() => {
  const { device, journal, intersection } = props;
  const nowMs = now.value;
  const bounds = (session: Interval) => {
    const start = Date.parse(session.startedAt);
    return {
      start,
      end: session.endedAt === null ? Math.max(start, nowMs) : Date.parse(session.endedAt),
    };
  };
  const a = bounds(device);
  const b = bounds(journal);
  const original = bounds(props.original);
  const start = Math.min(a.start, b.start, original.start);
  const end = Math.max(a.end, b.end, original.end, start + 1);
  const position = (time: number) => ((time - start) / (end - start)) * 100;
  const span = (range: { start: number; end: number }) => ({
    left: position(range.start),
    width: position(range.end) - position(range.start),
  });
  const common = intersection && bounds(intersection);
  const zone = common && span(common);
  const deviceBar = span(a);
  const logBar = span(b);
  // When the intervals are nested, put the label in the larger free part.
  const before = zone ? zone.left - deviceBar.left : deviceBar.width;
  const after = zone ? deviceBar.left + deviceBar.width - zone.left - zone.width : 0;
  const labelRight = after > before;
  const labelWidth = Math.max(before, after);
  // Keep the journal edge and the original scale in view while the draft moves.
  const ticks = [start, end, b.start, b.end, a.start, a.end, original.start, original.end];
  const visible: number[] = [];
  for (const time of ticks) {
    if (visible.every((other) => Math.abs(position(time) - position(other)) >= 17))
      visible.push(time);
  }
  const marks = visible
    .sort((x, y) => x - y)
    .map((time) => ({
      left: position(time),
      label: formatTime(new Date(time).toISOString(), props.timeZone),
      conflict: common && (time === common.start || time === common.end),
      seam: !common && (a.end <= b.start ? time === b.start : a.start >= b.end && time === b.end),
    }));
  const deviceDuration = formatDuration(elapsedSec(device.startedAt, a.end), currentLocale());
  const outsideLeft = deviceBar.left;
  const outsideRight = 100 - (deviceBar.left + deviceBar.width);
  const externalLeft = outsideLeft > outsideRight;
  const externalFitsOutside = Math.max(outsideLeft, outsideRight) >= 26;
  return {
    deviceBar,
    logBar,
    zone,
    labelRight,
    labelWidth,
    marks,
    deviceDuration,
    externalLeft,
    externalFitsOutside,
  };
});

function placement(span: { left: number; width: number }) {
  return { left: span.left + "%", width: span.width + "%" };
}
</script>

<template>
  <div class="rounded-panel border border-line/40 bg-surface-muted p-4 md:px-5">
    <div class="relative mb-3 h-4 font-code text-[11px] leading-4 text-fg-subtle">
      <span
        v-for="tick in scale.marks"
        :key="tick.left"
        class="absolute"
        :style="{ left: tick.left + '%' }"
        :class="[
          tick.left === 100 ? '-translate-x-full' : tick.left === 0 ? '' : '-translate-x-1/2',
          tick.conflict ? 'font-bold text-danger-ink' : tick.seam ? 'font-bold text-primary' : '',
        ]"
        >{{ tick.label }}</span
      >
    </div>
    <div class="relative flex flex-col gap-2 py-1">
      <div
        v-for="tick in scale.marks"
        :key="tick.left"
        aria-hidden="true"
        class="absolute inset-y-0 border-l"
        :class="tick.seam ? 'border-primary/30' : 'border-line/30'"
        :style="{ left: tick.left + '%' }"
      />
      <div
        v-if="scale.zone"
        aria-hidden="true"
        class="absolute inset-y-0 border-x border-danger/30 bg-danger-soft"
        :style="placement(scale.zone)"
      />
      <div class="relative h-8 md:h-[34px]">
        <div
          class="absolute inset-y-0 flex min-w-px items-center overflow-hidden rounded-field border border-primary/50 bg-primary-soft text-primary-ink"
          :style="placement(scale.deviceBar)"
          :class="scale.labelRight ? 'justify-end' : 'justify-start'"
        >
          <div
            v-if="scale.zone && scale.deviceBar.width > 0"
            class="absolute inset-y-0 flex items-center bg-danger/15 px-2 font-code text-[11px] font-bold whitespace-nowrap text-danger-ink"
            :class="
              scale.labelWidth < 32 && !scale.externalFitsOutside ? 'justify-end' : 'justify-center'
            "
            :style="
              placement({
                left: ((scale.zone.left - scale.deviceBar.left) / scale.deviceBar.width) * 100,
                width: (scale.zone.width / scale.deviceBar.width) * 100,
              })
            "
          >
            <span
              v-if="
                scale.zone.width >= (scale.labelWidth < 32 && !scale.externalFitsOutside ? 48 : 19)
              "
              >{{ duration }}</span
            >
          </div>
          <span
            v-if="scale.labelWidth >= 32"
            class="relative px-2 text-[11px] font-semibold whitespace-nowrap md:px-2.5 md:text-meta"
            >{{ t("unsent.onDevice") }}</span
          >
          <template v-else-if="!scale.zone && scale.labelWidth >= 20">
            <span class="sr-only">{{ t("unsent.onDevice") }}</span>
            <span class="w-full text-center font-code text-[11px] font-bold md:hidden">{{
              scale.deviceDuration
            }}</span>
            <span class="hidden w-full text-center text-meta font-semibold md:block">{{
              t("unsent.deviceShort")
            }}</span>
          </template>
        </div>
        <span
          v-if="scale.labelWidth < 32 && (scale.zone || scale.labelWidth < 20)"
          class="absolute inset-y-0 flex items-center px-2 text-[11px] font-semibold text-primary-ink md:text-meta"
          :class="
            scale.externalFitsOutside ? (scale.externalLeft ? 'left-0' : 'right-0') : 'left-0'
          "
          >{{ t("unsent.onDevice") }}</span
        >
      </div>
      <div class="relative h-8 md:h-[34px]">
        <div
          class="absolute inset-y-0 flex min-w-px items-center overflow-hidden rounded-field border border-line/70 bg-surface-island text-fg-muted"
          :style="placement(scale.logBar)"
        >
          <span
            v-if="scale.logBar.width >= 26"
            class="px-2 text-[11px] font-semibold whitespace-nowrap md:px-2.5 md:text-meta"
            >{{ t("unsent.inLog") }}</span
          >
        </div>
        <span
          v-if="scale.logBar.width < 26"
          class="absolute inset-y-0 flex items-center px-2 text-[11px] font-semibold text-fg-muted md:text-meta"
          :class="scale.logBar.left > 40 ? 'left-0' : 'right-0'"
          >{{ t("unsent.inLog") }}</span
        >
      </div>
    </div>
  </div>
</template>
