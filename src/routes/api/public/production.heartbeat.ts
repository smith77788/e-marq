/**
 * POST /api/public/production/heartbeat: a workshop reports that it is ready,
 * at least every 15 minutes. The first call also registers its public key.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { clientIp, createIpRateLimiter } from "@/lib/http/rateLimit";
import {
  json,
  ProductionError,
  readJson,
  requireNode,
  respond,
} from "@/lib/production/production.server";
import { assertUsablePublicKey } from "@/lib/production/recipe";
import { NodePublicKeySchema } from "@/lib/production/schemas";

const limiter = createIpRateLimiter({ limit: 60 });
const Body = z.object({ publicKey: NodePublicKeySchema.optional() }).strict();

export const Route = createFileRoute("/api/public/production/heartbeat")({
  server: {
    handlers: {
      POST: ({ request }) =>
        respond(async () => {
          if (!limiter.check(clientIp(request))) throw new ProductionError("rate_limited", 429);
          const node = await requireNode(request);
          const { publicKey } = Body.parse(await readJson(request, 2_000));
          const now = new Date().toISOString();
          if (publicKey && !node.public_key) {
            await assertUsablePublicKey(publicKey).catch(() => {
              throw new ProductionError("invalid_public_key", 400);
            });
            // `is null` keeps the first key if two calls race.
            const { error } = await supabaseAdmin
              .from("production_nodes")
              .update({ public_key: publicKey })
              .eq("id", node.id)
              .is("public_key", null);
            if (error) throw new Error(error.message);
          }
          const { data, error } = await supabaseAdmin
            .from("production_nodes")
            .update({ last_seen_at: now })
            .eq("id", node.id)
            .select("public_key")
            .single();
          if (error) throw new Error(error.message);
          const stored = NodePublicKeySchema.nullable().parse(data.public_key);
          if (!stored) throw new ProductionError("public_key_required", 400);
          // A new key needs a new connection: otherwise a stolen token could redirect recipes.
          if (publicKey && (publicKey.x !== stored.x || publicKey.y !== stored.y)) {
            throw new ProductionError("public_key_already_registered", 409);
          }
          return json({ nodeId: node.id, serverTime: now });
        }),
    },
  },
});
