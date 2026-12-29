<script setup lang="ts">
import { Smartphone } from "@lucide/vue";
import { useI18n } from "vue-i18n";

defineProps<{ range: string; note: string }>();
const { t } = useI18n();
</script>

<template>
  <div
    class="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-field bg-surface-muted px-4 py-3"
  >
    <div class="min-w-0 flex-1 basis-36">
      <p class="flex items-center gap-1.5 text-meta font-semibold text-primary-ink">
        <Smartphone :size="15" aria-hidden="true" />{{ t("unsent.onDevice") }}
      </p>
      <p v-if="note" class="mt-0.5 text-small wrap-anywhere whitespace-pre-wrap" v-text="note" />
    </div>
    <p class="font-code text-body font-bold">{{ range }}</p>
  </div>
</template>
