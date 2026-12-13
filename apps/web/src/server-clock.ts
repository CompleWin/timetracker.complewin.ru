import { estimateClockOffset } from "@stt/shared";
import { onMounted, onUnmounted, ref, type Ref } from "vue";

const TICK_MS = 1000;

let offsetMs = 0;

export function rememberServerNow(
  serverNow: string | null,
  sentAtMs: number,
  receivedAtMs: number,
): void {
  const serverMs = serverNow === null ? Number.NaN : Date.parse(serverNow);
  if (!Number.isFinite(serverMs)) return;
  // Пока серверное время попадает в интервал запроса, задержку сети нельзя
  // отличить от погрешности часов. Сохраняем уже известную поправку.
  if (sentAtMs + offsetMs <= serverMs && serverMs <= receivedAtMs + offsetMs) return;
  offsetMs = estimateClockOffset({ sentAtMs, receivedAtMs, serverNowMs: serverMs });
}

export function getClockOffsetMs(): number {
  return offsetMs;
}

export function restoreClockOffsetMs(storedOffsetMs: number): void {
  if (Number.isFinite(storedOffsetMs) && offsetMs === 0) {
    offsetMs = storedOffsetMs;
  }
}

export function serverNowMs(): number {
  return Date.now() + offsetMs;
}

export function useServerNow(): Ref<number> {
  const now = ref(serverNowMs());
  let timer: ReturnType<typeof setInterval> | undefined;
  onMounted(() => {
    timer = setInterval(() => (now.value = serverNowMs()), TICK_MS);
  });
  onUnmounted(() => clearInterval(timer));
  return now;
}
