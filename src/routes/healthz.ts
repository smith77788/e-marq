/**
 * GET /healthz — liveness check for the hosting platform (Railway healthcheck).
 * Answers without touching the database, so a slow Supabase never restarts the app.
 */
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/healthz")({
  server: {
    handlers: {
      GET: async () =>
        Response.json(
          { status: "ok", timestamp: new Date().toISOString() },
          { headers: { "Cache-Control": "no-store" } },
        ),
    },
  },
});
