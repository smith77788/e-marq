/**
 * /api/public/result-card/{token}
 *
 * GET  → the card as a 1200×630 PNG, drawn from the stored snapshot.
 * POST → a person opened the public page (link-preview bots do not run it).
 *        Three different networks unlock the publishing bonus.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { clientIp, createIpRateLimiter } from "@/lib/http/rateLimit";
import { renderResultCardPng } from "@/lib/share/cardImage.server";
import { RESULT_TOKEN, resultCardSchema } from "@/lib/share/resultCard";

const imageLimiter = createIpRateLimiter({ limit: 60 });
const viewLimiter = createIpRateLimiter({ limit: 20 });
const ipSchema = z.string().ip();

const fail = (error: string, status: number) =>
  Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store" } });

export const Route = createFileRoute("/api/public/result-card/$token")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        if (!RESULT_TOKEN.test(params.token)) return fail("not_found", 404);
        if (!imageLimiter.check(clientIp(request))) return fail("rate_limit_exceeded", 429);
        try {
          const { data, error } = await supabaseAdmin.rpc("get_public_result_card", {
            _token: params.token,
          });
          if (error) throw new Error(error.message);
          if (!data) return fail("not_found", 404);
          const png = await renderResultCardPng(resultCardSchema.parse(data));
          return new Response(png as BodyInit, {
            headers: {
              "Content-Type": "image/png",
              // Short, so that a closed card also disappears from caches soon.
              "Cache-Control": "public, max-age=300",
              "Content-Disposition": 'inline; filename="marq-result.png"',
            },
          });
        } catch (e) {
          console.error("[result-card] image failed", e);
          return fail("image_failed", 500);
        }
      },

      POST: async ({ request, params }) => {
        if (!RESULT_TOKEN.test(params.token)) return fail("not_found", 404);
        const ip = ipSchema.safeParse(clientIp(request));
        // Without a real address visitors cannot be told apart, so nothing counts.
        if (!ip.success) return new Response(null, { status: 204 });
        if (!viewLimiter.check(ip.data)) return fail("rate_limit_exceeded", 429);
        const { error } = await supabaseAdmin.rpc("record_result_card_view", {
          _token: params.token,
          _ip: ip.data,
        });
        if (error) {
          console.error("[result-card] view failed", error.message);
          return fail("view_failed", 500);
        }
        return new Response(null, { status: 204 });
      },
    },
  },
});
