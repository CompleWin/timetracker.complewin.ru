import { describe, expect, it } from "vitest";
import { mergeSessionConflict, sessionIntersection, updateSessionBody } from "@stt/shared";

const start = "2026-10-31T09:00:00.000Z";
const middle = "2026-10-31T09:15:00.000Z";
const end = "2026-10-31T09:30:00.000Z";
const later = "2026-10-31T09:45:00.000Z";
const device = { startedAt: start, endedAt: end, note: "План Anki" };
const journal = { startedAt: middle, endedAt: later, note: "Повторение карточек" };

describe("14. разрешение пересечения", () => {
  it("вычисляет общую часть, объединяет границы и оставляет заметку журнала первой", () => {
    expect(sessionIntersection(device, journal)).toEqual({ startedAt: middle, endedAt: end });
    expect(mergeSessionConflict(device, journal)).toEqual({
      startedAt: start,
      endedAt: later,
      note: "Повторение карточек\nПлан Anki",
    });
  });

  it.each([
    ["a", "a", "a"],
    ["", "b", "b"],
    ["a", "", "a"],
    ["", "", ""],
  ])("не дублирует текст и не добавляет пустую строку (%s, %s)", (local, logged, expected) => {
    expect(
      mergeSessionConflict({ ...device, note: local }, { ...journal, note: logged }).note,
    ).toBe(expected);
  });

  it("сравнивает моменты с учетом смещения и не считает стык пересечением", () => {
    const touching = { ...journal, startedAt: "2026-10-31T12:30:00.000+03:00" };
    expect(sessionIntersection(touching, device)).toBeNull();
    expect(
      sessionIntersection({ ...journal, startedAt: "2026-10-31T12:31:00.000+03:00" }, device),
    ).toBeNull();
  });

  it("показывает фактическое пересечение и сохраняет идущий таймер с любой стороны", () => {
    const running = { ...journal, endedAt: null };
    expect(sessionIntersection(running, device)).toEqual({ startedAt: middle, endedAt: end });
    expect(sessionIntersection(running, { ...device, endedAt: null })).toEqual({
      startedAt: middle,
      endedAt: null,
    });
    for (const merged of [
      mergeSessionConflict(running, device),
      mergeSessionConflict(device, running),
    ]) {
      expect(merged).toMatchObject({ startedAt: start, endedAt: null });
    }
  });
});

describe("PATCH при разрешении конфликта", () => {
  const id = "c0839e27-97e2-4581-9eb3-30a06e0cc352";
  it("сохраняет список замен и явный флаг возобновления", () => {
    const body = { startedAt: start, resume: true, replaceSessionIds: [id] };
    expect(updateSessionBody.parse(body)).toEqual(body);
  });

  it.each([
    { replaceSessionIds: [id] },
    { note: "", replaceSessionIds: ["bad"] },
    { note: "", replaceSessionIds: [id, id] },
    { note: "", resume: "true" },
    { endedAt: end, resume: true },
    { endedAt: null, resume: true },
  ])("отклоняет некорректное тело %o", (body) => {
    expect(updateSessionBody.safeParse(body).success).toBe(false);
  });
});
