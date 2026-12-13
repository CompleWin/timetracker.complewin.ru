<script setup lang="ts" generic="Value extends string | number">
import { nextTick, useId, useTemplateRef, watch } from "vue";
import AppChip from "./ui/AppChip.vue";
import AppSectionLabel from "./ui/AppSectionLabel.vue";
import AppTooltip from "./ui/AppTooltip.vue";

const props = defineProps<{
  legend: string;
  legendHidden?: boolean;
  hint?: string;
  options: { value: Value; label: string }[];
  disabled?: boolean;
  restoreFocus?: boolean;
}>();

const model = defineModel<Value>({ required: true });
const groupName = useId();
const legendId = useId();
const fieldset = useTemplateRef("fieldset");
const groupLegend = useTemplateRef("groupLegend");

watch(
  () => props.disabled,
  async (disabled) => {
    const group = fieldset.value;
    const legend = groupLegend.value;
    if (!props.restoreFocus || !group || !legend) return;
    if (disabled) {
      const focused = document.activeElement;
      if (focused instanceof HTMLInputElement && group.contains(focused)) {
        legend.focus({ preventScroll: true });
      }
      return;
    }
    await nextTick();
    if (document.activeElement === legend) {
      group.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true });
    }
  },
);
</script>

<template>
  <fieldset ref="fieldset" :disabled :aria-labelledby="legendId">
    <legend
      ref="groupLegend"
      :tabindex="restoreFocus ? -1 : undefined"
      :class="legendHidden ? 'sr-only' : 'relative mb-2 flex items-center gap-2'"
    >
      <AppSectionLabel :id="legendId">{{ legend }}</AppSectionLabel>
      <AppTooltip v-if="hint !== undefined" :subject="legend" :text="hint" />
    </legend>
    <div class="flex flex-wrap gap-2">
      <AppChip
        v-for="option in options"
        :key="option.value"
        as="label"
        size="sm"
        :active="model === option.value"
      >
        <input
          v-model="model"
          type="radio"
          class="sr-only"
          :name="groupName"
          :value="option.value"
        />
        {{ option.label }}
      </AppChip>
    </div>
  </fieldset>
</template>
