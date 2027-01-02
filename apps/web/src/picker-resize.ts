import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { fitListHeight, readListHeight, storeListHeight } from "./picker-size.ts";

export const DESKTOP_QUERY = "(min-width: 768px)";

export function usePickerResize() {
  const preferredHeight = ref<number | null>(null);
  const viewportHeight = ref<number | null>(null);
  const listHeight = computed(() =>
    viewportHeight.value === null
      ? null
      : fitListHeight(preferredHeight.value, viewportHeight.value),
  );

  onMounted(() => window.addEventListener("resize", remeasure));
  onBeforeUnmount(() => window.removeEventListener("resize", remeasure));

  function remeasure(): void {
    viewportHeight.value = window.matchMedia(DESKTOP_QUERY).matches ? window.innerHeight : null;
  }

  function refresh(): void {
    preferredHeight.value = readListHeight();
    remeasure();
  }

  function resize(next: number, saveNow: boolean): void {
    if (viewportHeight.value === null) return;
    const fitted = fitListHeight(next, viewportHeight.value);
    if (fitted === listHeight.value) return;
    preferredHeight.value = fitted;
    if (saveNow) save();
  }

  function save(): void {
    if (listHeight.value !== null) storeListHeight(listHeight.value);
  }

  function reset(): void {
    preferredHeight.value = null;
    storeListHeight(null);
  }

  return { listHeight, refresh, resize, save, reset };
}
