<script setup lang="ts">
import { X } from "@lucide/vue";
import { onBeforeUnmount, onMounted, useId, useTemplateRef } from "vue";
import { useI18n } from "vue-i18n";
import AppIconButton from "./AppIconButton.vue";

const props = defineProps<{
  title: string;
  size?: "wide" | "large";
  closeDisabled?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();

const widths = { wide: "w-[520px]", large: "w-[720px]" };

const { t } = useI18n();
const titleId = useId();
const dialog = useTemplateRef("dialog");
let opener: HTMLElement | null = null;

onMounted(() => {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dialog.value?.showModal();
  if (!dialog.value?.querySelector("[autofocus]")) {
    dialog.value?.querySelector<HTMLElement>("input, select, textarea")?.focus();
  }
});

onBeforeUnmount(() => {
  dialog.value?.close();
  opener?.focus();
});

function close(): void {
  if (!props.closeDisabled) emit("close");
}
</script>

<template>
  <dialog
    ref="dialog"
    :aria-labelledby="titleId"
    :class="size === undefined ? 'w-[460px]' : widths[size]"
    class="m-auto max-w-[calc(100vw-32px)] rounded-island border border-line bg-surface-island p-[18px] text-fg shadow-modal backdrop:bg-overlay md:p-7"
    @cancel.prevent="close"
  >
    <div class="mb-5 flex items-start justify-between gap-2 md:gap-4">
      <h2 :id="titleId" class="min-w-0 text-h3 wrap-anywhere">{{ title }}</h2>
      <AppIconButton :label="t('dialog.close')" size="sm" :disabled="closeDisabled" @click="close">
        <X
          :size="17"
          absolute-stroke-width
          class="max-md:mt-[7px] max-md:self-start"
          aria-hidden="true"
        />
      </AppIconButton>
    </div>
    <slot />
    <div
      v-if="$slots.actions"
      class="mt-6 flex flex-col-reverse gap-3 md:flex-row md:items-center md:justify-end"
    >
      <slot name="actions" />
    </div>
    <p v-if="$slots.note" class="mt-3 text-meta text-fg-subtle"><slot name="note" /></p>
  </dialog>
</template>
