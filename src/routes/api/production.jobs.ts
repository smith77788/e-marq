/**
 * POST /api/production/jobs: creates made-to-measure jobs for one order line.
 * Owner or admin only. Measurements are personal data: the customer's consent is required.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  json,
  ProductionError,
  readJson,
  requireAdmin,
  respond,
  runProductionSweep,
} from "@/lib/production/production.server";
import { FootMeasuresSchema, MaterialSchema } from "@/lib/production/schemas";

const Create = z
  .object({
    tenantId: z.string().uuid(),
    orderItemId: z.string().uuid(),
    material: MaterialSchema,
    feet: z.array(FootMeasuresSchema).min(1).max(2),
    consent: z
      .object({ given: z.literal(true), method: z.enum(["written", "online", "in_person"]) })
      .strict(),
  })
  .strict()
  .refine((b) => new Set(b.feet.map((f) => f.side)).size === b.feet.length, {
    message: "one_entry_per_side",
    path: ["feet"],
  });

export const Route = createFileRoute("/api/production/jobs")({
  server: {
    handlers: {
      POST: ({ request }) =>
        respond(async () => {
          const body = Create.parse(await readJson(request));
          const userId = await requireAdmin(request, body.tenantId);
          const item = await supabaseAdmin
            .from("order_items")
            .select("id, order_id")
            .eq("id", body.orderItemId)
            .eq("tenant_id", body.tenantId)
            .maybeSingle();
          if (item.error) throw new Error(item.error.message);
          if (!item.data) throw new ProductionError("order_item_not_found", 404);
          const orderId = item.data.order_id;
          const { data, error } = await supabaseAdmin
            .from("production_jobs")
            .insert(
              body.feet.map((measures) => ({
                tenant_id: body.tenantId,
                order_id: orderId,
                order_item_id: body.orderItemId,
                product_type: "insole",
                side: measures.side,
                material: body.material,
                measures,
                consent_at: new Date().toISOString(),
                consent_method: body.consent.method,
                consent_recorded_by: userId,
              })),
            )
            .select("id, side");
          if (error?.code === "23505") throw new ProductionError("part_already_in_production", 409);
          if (error) throw new Error(error.message);
          return json({ jobs: data, sweep: await runProductionSweep(body.tenantId) }, 201);
        }),
    },
  },
});
