<script setup lang="ts">
import type { LucideIcon } from "@lucide/vue";

defineProps<{ icon: LucideIcon; actionLabel?: string }>();
const emit = defineEmits<{ action: [] }>();
</script>

<template>
  <div
    role="status"
    class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 bg-surface-inverse px-4 py-3 text-small text-fg-inverse md:px-8"
  >
    <div class="flex min-w-0 items-center gap-2">
      <component :is="icon" :size="15" aria-hidden="true" class="flex-none" />
      <span class="min-w-0 break-words"><slot /></span>
    </div>
    <button
      v-if="actionLabel"
      type="button"
      class="inline-flex min-h-11 flex-none cursor-pointer items-center justify-center rounded-full border border-white/40 px-3.5 text-small font-semibold text-fg-inverse transition-colors duration-150 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary md:min-h-8"
      @click="emit('action')"
    >
      {{ actionLabel }}
    </button>
  </div>
</template>
