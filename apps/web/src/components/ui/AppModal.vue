<script setup lang="ts">
import { X } from "@lucide/vue";
import { onBeforeUnmount, onMounted, useId, useTemplateRef } from "vue";
import { useI18n } from "vue-i18n";
import AppIconButton from "./AppIconButton.vue";

const props = defineProps<{
  title: string;
  size?: "wide" | "conflict";
  closeDisabled?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();

const widths = {
  wide: "w-[520px]",
  conflict:
    "w-full max-w-full mt-auto mb-0 max-h-dvh rounded-t-island px-5 pt-2.5 pb-6 md:my-auto md:w-[540px] md:rounded-island md:px-7 md:py-6",
};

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
    :aria-labelledby="$slots.panel ? undefined : titleId"
    :aria-label="$slots.panel ? title : undefined"
    :class="
      $slots.panel
        ? 'my-auto flex w-fit max-w-[calc(100vw-32px)] items-center gap-4 overflow-visible bg-transparent min-[1220px]:pl-[370px]'
        : [
            'bg-surface-island shadow-modal',
            size === undefined ? 'w-[460px]' : widths[size],
            size !== 'conflict' &&
              'my-auto max-w-[calc(100vw-32px)] rounded-island border border-line p-[18px] md:p-7',
          ]
    "
    class="mx-auto text-fg backdrop:bg-overlay"
    @click.self="$slots.panel && close()"
    @cancel.prevent="close"
  >
    <div
      :inert="!!$slots.panel"
      :aria-hidden="$slots.panel ? true : undefined"
      :class="
        $slots.panel
          ? 'hidden max-h-[calc(100dvh-32px)] w-[460px] overflow-auto rounded-island border border-line bg-surface-island p-7 shadow-modal min-[864px]:block'
          : 'contents'
      "
    >
      <template v-if="size === 'conflict'">
        <h2 :id="titleId" class="sr-only">{{ title }}</h2>
        <div aria-hidden="true" class="mx-auto mb-1.5 h-1 w-9 rounded-full bg-fg/18 md:hidden" />
        <slot name="header" />
      </template>
      <div v-else class="mb-5 flex items-start justify-between gap-2 md:gap-4">
        <h2 :id="titleId" class="min-w-0 text-h3 wrap-anywhere">{{ title }}</h2>
        <AppIconButton
          :label="t('dialog.close')"
          size="sm"
          :disabled="closeDisabled"
          @click="close"
        >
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
    </div>
    <slot name="panel" />
  </dialog>
</template>
