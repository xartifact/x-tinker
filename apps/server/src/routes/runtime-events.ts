import { Hono } from "hono";
import { validateErrorEvent, createErrorEvent } from "@xartifact/x-tinker-shared";
import { recordEvent } from "../runtime-events/store.js";

export const runtimeEventRouter = new Hono();

/**
 * POST /api/events
 *
 * Validate and persist an SDK error event.
 */
runtimeEventRouter.post("/events", async (c) => {
  const body = await c.req.json();

  const validationError = validateErrorEvent(body);
  if (validationError) {
    return c.json({ error: validationError }, 400);
  }

  // Normalize: guarantee id (uuid) + timestamp exist, so events.id matches
  // rawEvent.id and fixes.event_id stays a valid foreign key
  const event = createErrorEvent(body as Parameters<typeof createErrorEvent>[0]);
  console.log(`[server] Received error event: ${event.id} — ${event.errorType}: ${event.message}`);

  await recordEvent(event);

  return c.json({
    eventId: event.id,
    status: "accepted",
    message: "Error event received",
  }, 202);
});
