const STORAGE_KEY = "stt.pickerSize";
const MIN_LIST_HEIGHT = 400;
const MIN_LIST_SHARE = 0.55;
const MAX_LIST_SHARE = 0.75;

export function fitListHeight(height: number | null, viewportHeight: number): number {
  const min = Math.min(MIN_LIST_HEIGHT, Math.floor(viewportHeight * MIN_LIST_SHARE));
  const max = Math.floor(viewportHeight * MAX_LIST_SHARE);
  return Math.round(Math.min(Math.max(height ?? max, min), max));
}

export function readListHeight(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const stored: unknown = JSON.parse(raw);
    if (typeof stored !== "object" || stored === null || !("listHeight" in stored)) return null;
    const { listHeight } = stored;
    return typeof listHeight === "number" && Number.isInteger(listHeight) && listHeight > 0
      ? listHeight
      : null;
  } catch {
    return null;
  }
}

export function storeListHeight(listHeight: number | null): void {
  try {
    if (listHeight === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify({ listHeight }));
  } catch {
    return;
  }
}
