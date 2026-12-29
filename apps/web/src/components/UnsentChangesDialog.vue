<script setup lang="ts">
import { ChevronLeft, ChevronRight, X } from "@lucide/vue";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useOfflineStore } from "../stores/offline.ts";
import { useSessionStore } from "../stores/session.ts";
import UnsentChange from "./UnsentChange.vue";
import AppModal from "./ui/AppModal.vue";
import AppIconButton from "./ui/AppIconButton.vue";

defineEmits<{ close: [] }>();
const { t } = useI18n();
const offline = useOfflineStore();
const session = useSessionStore();
const index = ref(0);
const manual = ref(false);
const busy = ref(false);
const items = computed(() => offline.unsentItems);
const item = computed(() => items.value[index.value]);
const segments = computed(() => {
  const start = Math.max(0, Math.min(index.value - 2, items.value.length - 5));
  return items.value.slice(start, start + 5);
});
const header = useTemplateRef("header");
const iconClass =
  "relative isolate before:absolute before:-z-10 before:size-[30px] before:rounded-full before:bg-surface-page hover:bg-transparent! hover:before:bg-surface-active md:size-[30px]";

watch(items, (next, previous) => {
  const selected = previous[index.value];
  const retained = next.findIndex((entry) => entry.id === selected?.id);
  index.value = retained >= 0 ? retained : Math.max(0, Math.min(index.value, next.length - 1));
});

watch(
  () => item.value?.id,
  async () => {
    manual.value = false;
    busy.value = false;
    await nextTick();
    const dialog = header.value?.closest("dialog");
    dialog?.scrollTo(0, 0);
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog
        .querySelector<HTMLElement>("input:checked, button:not(:disabled)")
        ?.focus({ preventScroll: true });
    }
  },
);
</script>

<template>
  <AppModal
    :title="t('unsent.title')"
    size="conflict"
    :close-disabled="busy"
    @close="$emit('close')"
  >
    <template #header>
      <div ref="header" class="mb-3 flex items-center gap-2 md:mb-4">
        <button
          v-if="manual"
          type="button"
          class="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-full pr-2 pl-1 text-small font-semibold text-primary transition-colors duration-150 hover:bg-primary-soft disabled:cursor-not-allowed disabled:opacity-50 md:min-h-[30px]"
          :disabled="busy"
          @click="manual = false"
        >
          <ChevronLeft :size="17" aria-hidden="true" />{{ t("unsent.back") }}
        </button>
        <template v-else-if="items.length > 1">
          <div class="flex min-w-0 items-center gap-2.5">
            <div class="flex min-w-0 gap-1" aria-hidden="true">
              <span
                v-for="entry in segments"
                :key="entry.id"
                class="h-1 rounded-full"
                :class="entry.id === item?.id ? 'w-7 bg-primary' : 'w-3.5 bg-surface-active'"
              />
            </div>
            <span class="font-code text-meta whitespace-nowrap text-fg-subtle" aria-live="polite">{{
              t("unsent.step", { current: index + 1, total: items.length })
            }}</span>
          </div>
          <div class="ml-auto flex items-center md:gap-1.5">
            <AppIconButton
              size="sm"
              :label="t('unsent.previous')"
              :class="iconClass"
              :disabled="busy || index === 0"
              @click="index--"
            >
              <ChevronLeft :size="17" aria-hidden="true" />
            </AppIconButton>
            <AppIconButton
              size="sm"
              :label="t('unsent.next')"
              :class="iconClass"
              :disabled="busy || index === items.length - 1"
              @click="index++"
            >
              <ChevronRight :size="17" aria-hidden="true" />
            </AppIconButton>
          </div>
        </template>
        <AppIconButton
          size="sm"
          :label="t('dialog.close')"
          :class="[iconClass, !manual && items.length > 1 ? 'md:ml-2' : 'ml-auto']"
          :disabled="busy"
          @click="$emit('close')"
        >
          <X :size="17" aria-hidden="true" />
        </AppIconButton>
      </div>
    </template>
    <UnsentChange
      v-if="item"
      :key="item.id"
      v-model:manual="manual"
      v-model:busy="busy"
      :item
      :time-zone="session.user?.timezone ?? null"
    />
  </AppModal>
</template>
