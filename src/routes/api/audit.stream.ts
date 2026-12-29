/**
 * POST /api/audit/stream  { tenantId }  →  text/event-stream
 *
 * Живий аудит магазину: кожен етап повідомляється одразу після виконання.
 * Лише читання. POST, а не GET, бо токен передається в Authorization.
 */
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { createIpRateLimiter } from "@/lib/http/rateLimit";
import { auditAnalytics } from "@/lib/audit/analytics";
import { runAudit } from "@/lib/audit/pipeline";
import { createSupabaseSource } from "@/lib/audit/source.server";
import { encodeSse } from "@/lib/audit/sse";
import type { AuditEvent } from "@/lib/audit/types";

const BodySchema = z.object({ tenantId: z.string().uuid() });
const HEARTBEAT_MS = 10_000;
/** Аудит читає всю історію замовлень, тому частоту на користувача обмежено. */
const limiter = createIpRateLimiter({ limit: 10, windowMs: 60_000 });

function fail(error: string, status: number) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const Route = createFileRoute("/api/audit/stream")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const url = process.env.SUPABASE_URL;
        const key = process.env.SUPABASE_PUBLISHABLE_KEY;
        if (!url || !key) return fail("Сервер не налаштовано: немає доступу до бази.", 500);

        const auth = request.headers.get("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!token) return fail("Увійдіть, щоб запустити аудит.", 401);

        const body = BodySchema.safeParse(await request.json().catch(() => null));
        if (!body.success) return fail("Не вказано магазин.", 400);
        const { tenantId } = body.data;

        const sb = createClient<Database>(url, key, {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const { data: userData, error: userError } = await sb.auth.getUser(token);
        if (userError || !userData.user) return fail("Сесія завершилась. Увійдіть ще раз.", 401);

        // Замовлення бачать лише адміністратори магазину. Без цієї перевірки
        // RLS повернув би порожній список, і аудит сказав би «немає замовлень».
        const { data: isAdmin, error: roleError } = await sb.rpc("is_tenant_admin", {
          _tenant_id: tenantId,
        });
        if (roleError) return fail("Не вдалося перевірити доступ до магазину.", 502);
        if (!isAdmin) return fail("Аудит доступний лише адміністратору магазину.", 403);
        if (!limiter.check(`${userData.user.id}:${tenantId}`)) {
          return fail("Забагато запусків. Спробуйте за хвилину.", 429);
        }

        const encoder = new TextEncoder();
        const events = runAudit(createSupabaseSource(sb, tenantId), auditAnalytics);
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (text: string) => {
              if (!closed) controller.enqueue(encoder.encode(text));
            };
            heartbeat = setInterval(() => send(": ping\n\n"), HEARTBEAT_MS);
            try {
              for await (const event of events) {
                if (closed) break;
                send(encodeSse(event));
                // Віддаємо керування, щоб подія пішла в мережу до наступного етапу.
                await new Promise((r) => setTimeout(r, 0));
              }
            } catch (e) {
              console.error("[audit/stream]", e instanceof Error ? e.message : e);
              const event: AuditEvent = {
                type: "error",
                message: "Не вдалося дочитати дані магазину. Спробуйте ще раз.",
              };
              send(encodeSse(event));
            } finally {
              clearInterval(heartbeat);
              if (!closed) {
                closed = true;
                controller.close();
              }
            }
          },
          cancel() {
            closed = true;
            clearInterval(heartbeat);
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no",
          },
        });
      },
    },
  },
});
