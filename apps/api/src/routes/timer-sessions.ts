import { sessionPeriodQuery, stopSessionBody, updateSessionBody } from "@stt/shared";
import { Hono } from "hono";
import { database } from "../db/client.ts";
import type { AuthedEnv } from "../env.ts";
import { readIdempotencyKey, runIdempotent } from "../http/idempotency.ts";
import { jsonBody, optionalJsonBody, queryParams } from "../http/validation.ts";
import { stopSessionOffline } from "../timers/offline-stop.ts";
import { deleteSession, updateSession } from "../timers/session-edits.ts";
import { getSession, listPeriodSessions, stopSession, stopSessionById } from "../timers/timers.ts";

export const timerSessions = new Hono<AuthedEnv>()
  .get("/", queryParams(sessionPeriodQuery), async (c) => {
    const query = c.req.valid("query");
    const db = database(c.env);
    return c.json({ sessions: await listPeriodSessions(db, c.var.user.id, query, c.var.now) });
  })
  .get("/:id", async (c) => {
    const session = await getSession(database(c.env), c.var.user.id, c.req.param("id"), c.var.now);
    return c.json({ session });
  })
  .patch("/:id", jsonBody(updateSessionBody), async (c) => {
    const key = readIdempotencyKey(c);
    const db = database(c.env);
    const reply = await runIdempotent(db, c.var.user.id, key, c.var.now, 200, (write) =>
      updateSession(write, c.req.param("id"), c.req.valid("json")),
    );
    return c.json(reply.body, reply.status);
  })
  .delete("/:id", async (c) => {
    await deleteSession(database(c.env), c.var.user.id, c.req.param("id"), c.var.now);
    return c.body(null, 204);
  })
  .post("/:id/stop", async (c) => {
    const key = readIdempotencyKey(c);
    const body = await optionalJsonBody(c, stopSessionBody);
    const db = database(c.env);
    const expectedRunId = c.req.header("X-STT-Run-Id");
    if (body === undefined && key === null && expectedRunId === undefined) {
      return c.json({
        session: await stopSession(db, c.var.user.id, c.req.param("id"), c.var.now),
      });
    }
    const reply = await runIdempotent(db, c.var.user.id, key, c.var.now, 200, (write) =>
      body === undefined
        ? stopSessionById(write, c.req.param("id"), expectedRunId)
        : stopSessionOffline(write, c.req.param("id"), body),
    );
    return c.json(reply.body, reply.status);
  });
