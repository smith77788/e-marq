/**
 * POST /api/production/nodes: connects a workshop. Owner or admin only.
 * The token is returned once; the database keeps its hash.
 * PATCH switches a workshop on or off.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  json,
  mintNodeToken,
  ProductionError,
  readJson,
  requireAdmin,
  respond,
} from "@/lib/production/production.server";
import { MachineSchema } from "@/lib/production/schemas";

const Create = z
  .object({
    tenantId: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    country: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/),
    city: z.string().trim().min(1).max(120),
    machine: MachineSchema,
  })
  .strict();
const Patch = z
  .object({ tenantId: z.string().uuid(), nodeId: z.string().uuid(), isActive: z.boolean() })
  .strict();

export const Route = createFileRoute("/api/production/nodes")({
  server: {
    handlers: {
      POST: ({ request }) =>
        respond(async () => {
          const body = Create.parse(await readJson(request));
          const userId = await requireAdmin(request, body.tenantId);
          const { token, prefix, hash } = await mintNodeToken();
          const { data, error } = await supabaseAdmin
            .from("production_nodes")
            .insert({
              tenant_id: body.tenantId,
              name: body.name,
              country: body.country,
              city: body.city,
              machine: body.machine,
              token_prefix: prefix,
              token_hash: hash,
              created_by: userId,
            })
            .select("id")
            .single();
          if (error) throw new Error(error.message);
          return json({ id: data.id, token }, 201);
        }),
      PATCH: ({ request }) =>
        respond(async () => {
          const body = Patch.parse(await readJson(request));
          await requireAdmin(request, body.tenantId);
          const { data, error } = await supabaseAdmin
            .from("production_nodes")
            .update({ is_active: body.isActive, updated_at: new Date().toISOString() })
            .eq("id", body.nodeId)
            .eq("tenant_id", body.tenantId)
            .select("id");
          if (error) throw new Error(error.message);
          if (data.length === 0) throw new ProductionError("production_node_not_found", 404);
          return json({ ok: true });
        }),
    },
  },
});
