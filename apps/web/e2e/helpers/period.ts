import { expect, type Locator } from "@playwright/test";
import { button, group, textOf } from "./ui.ts";

type PeriodValues = {
  start?: string;
  end?: string;
  date?: string;
};

export function periodField(form: Locator): Locator {
  return form.getByRole("button", { name: /^Дата и время/ });
}

export function periodTime(form: Locator, name: "Начало" | "Конец"): Locator {
  return group(form, name).getByRole("textbox", { name, exact: true });
}

export async function expectPeriod(form: Locator, start: string, end: string): Promise<void> {
  const field = periodField(form);
  await expect(textOf(field, start)).toBeVisible();
  await expect(textOf(field, end)).toBeVisible();
}

export async function setPeriod(form: Locator, { start, end, date }: PeriodValues): Promise<void> {
  await periodField(form).press("Enter");
  if (date) {
    const target = new Date(date);
    const day = target.toLocaleDateString("ru-RU", {
      timeZone: "UTC",
      weekday: "long",
      day: "numeric",
      month: "long",
    });
    const current = await group(form, "Начало").getByRole("button").innerText();
    const [, month, year] = current.split(".");
    const months =
      (Number(year) - target.getUTCFullYear()) * 12 + Number(month) - 1 - target.getUTCMonth();
    for (let index = 0; index < months; index++) await button(form, "Предыдущий месяц").click();
    await button(form, day).click();
  }
  if (start !== undefined) await periodTime(form, "Начало").fill(start);
  if (end !== undefined) await periodTime(form, "Конец").fill(end);
  await button(form, "Готово").click();
}
