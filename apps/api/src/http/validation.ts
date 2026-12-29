import type { Context } from "hono";
import { validator } from "hono/validator";
import type { z } from "zod";
import { validationError, type FieldErrors } from "./errors.ts";

export function jsonBody<Schema extends z.ZodType>(schema: Schema) {
  return validator("json", (value): z.output<Schema> => parseOrThrow(schema, value));
}

export async function optionalJsonBody<Schema extends z.ZodType>(
  c: Context,
  schema: Schema,
): Promise<z.output<Schema> | undefined> {
  const raw = await c.req.text();
  if (raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw validationError({ [WHOLE_BODY_FIELD]: "Invalid JSON" });
  }
  return parseOrThrow(schema, parsed);
}

export function queryParams<Schema extends z.ZodType>(schema: Schema) {
  return validator("query", (value): z.output<Schema> => parseOrThrow(schema, value));
}

function parseOrThrow<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw validationError(fieldErrors(parsed.error));
  return parsed.data;
}

const WHOLE_BODY_FIELD = "body";

function fieldErrors(error: z.ZodError): FieldErrors {
  return Object.fromEntries(error.issues.map((issue) => [fieldName(issue), issue.message]));
}

function fieldName(issue: z.core.$ZodIssue): string {
  return issue.path.join(".") || WHOLE_BODY_FIELD;
}
