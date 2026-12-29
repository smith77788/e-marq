/**
 * POST /api/ingestion: import of customers and orders from a file.
 * The browser streams the file and sends batches: start, batch 1..n, finish.
 * Auth: Bearer JWT of a workspace owner or admin.
 */
import { createFileRoute } from "@tanstack/react-router";
import { requireTenantAdmin } from "@/lib/auth/requireTenantAdmin.server";
import {
  finishImport,
  importRawBatch,
  IngestionError,
  startImport,
} from "@/lib/ingestion/ingest.server";
import { ingestionRequestSchema, type IngestionResponse } from "@/lib/ingestion/protocol";

const MAX_BODY_CHARS = 8_000_000;

function reply(body: IngestionResponse, status = 200) {
  return Response.json(body, { status });
}

export const Route = createFileRoute("/api/ingestion")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_CHARS) {
            return reply({ ok: false, error: "Завелика частина файлу." }, 413);
          }
          const body = await request.text();
          if (body.length > MAX_BODY_CHARS) {
            return reply({ ok: false, error: "Завелика частина файлу." }, 413);
          }
          let json: unknown;
          try {
            json = JSON.parse(body);
          } catch {
            return reply({ ok: false, error: "Некоректний запит." }, 400);
          }
          const parsed = ingestionRequestSchema.safeParse(json);
          if (!parsed.success) return reply({ ok: false, error: "Некоректний запит." }, 400);
          const input = parsed.data;

          const auth = await requireTenantAdmin(request, input.tenantId);
          if (!auth.ok) return reply({ ok: false, error: auth.error }, auth.status);

          if (input.action === "start") {
            const jobId = await startImport(input, auth.userId);
            return reply({ ok: true, jobId, imported: 0, failed: 0, errors: [] });
          }
          if (input.action === "batch") {
            const { imported, failed, errors } = await importRawBatch(input);
            return reply({ ok: true, jobId: input.jobId, imported, failed, errors });
          }
          const { imported, failed } = await finishImport(input);
          return reply({ ok: true, jobId: input.jobId, imported, failed, errors: [] });
        } catch (error) {
          if (error instanceof IngestionError) {
            return reply({ ok: false, error: error.message }, error.status);
          }
          console.error("[ingestion] unexpected error", error);
          return reply({ ok: false, error: "Внутрішня помилка сервера." }, 500);
        }
      },
    },
  },
});
