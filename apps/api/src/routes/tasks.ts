import {
  createSessionBody,
  createTaskBody,
  startTimerBody,
  taskListQuery,
  taskSessionsQuery,
  updateTaskBody,
} from "@stt/shared";
import { Hono } from "hono";
import { database } from "../db/client.ts";
import type { AuthedEnv } from "../env.ts";
import { readIdempotencyKey, runIdempotent } from "../http/idempotency.ts";
import { jsonBody, optionalJsonBody, queryParams } from "../http/validation.ts";
import { createTask, deleteTask, getTask, listTasks, updateTask } from "../tasks/tasks.ts";
import { addSession } from "../timers/session-edits.ts";
import { listTaskSessions, startTimer, stopTaskTimer } from "../timers/timers.ts";

export const tasks = new Hono<AuthedEnv>()
  .get("/", queryParams(taskListQuery), async (c) => {
    const query = c.req.valid("query");
    return c.json({ tasks: await listTasks(database(c.env), c.var.user.id, query, c.var.now) });
  })
  .post("/", jsonBody(createTaskBody), async (c) => {
    const task = await createTask(database(c.env), c.var.user.id, c.req.valid("json"), c.var.now);
    return c.json({ task }, 201);
  })
  .get("/:id", async (c) => {
    const task = await getTask(database(c.env), c.var.user.id, c.req.param("id"), c.var.now);
    return c.json({ task });
  })
  .patch("/:id", jsonBody(updateTaskBody), async (c) => {
    const task = await updateTask(
      database(c.env),
      c.var.user.id,
      c.req.param("id"),
      c.req.valid("json"),
      c.var.now,
    );
    return c.json({ task });
  })
  .delete("/:id", async (c) => {
    await deleteTask(database(c.env), c.var.user.id, c.req.param("id"));
    return c.body(null, 204);
  })
  .post("/:id/start", async (c) => {
    const key = readIdempotencyKey(c);
    const body = await optionalJsonBody(c, startTimerBody);
    const startedAt = body?.startedAt === undefined ? undefined : new Date(body.startedAt);
    const db = database(c.env);
    const reply = await runIdempotent(db, c.var.user.id, key, c.var.now, 201, async () => ({
      session: await startTimer(db, c.var.user.id, c.req.param("id"), c.var.now, startedAt),
    }));
    return c.json(reply.body, reply.status);
  })
  .post("/:id/stop", async (c) => {
    const session = await stopTaskTimer(
      database(c.env),
      c.var.user.id,
      c.req.param("id"),
      c.var.now,
    );
    return c.json({ session });
  })
  .get("/:id/sessions", queryParams(taskSessionsQuery), async (c) => {
    const sessions = await listTaskSessions(
      database(c.env),
      c.var.user.id,
      c.req.param("id"),
      c.req.valid("query"),
      c.var.now,
    );
    return c.json({ sessions });
  })
  .post("/:id/sessions", jsonBody(createSessionBody), async (c) => {
    const key = readIdempotencyKey(c);
    const db = database(c.env);
    const reply = await runIdempotent(db, c.var.user.id, key, c.var.now, 201, async () => ({
      session: await addSession(
        db,
        c.var.user.id,
        c.req.param("id"),
        c.req.valid("json"),
        c.var.now,
      ),
    }));
    return c.json(reply.body, reply.status);
  });
