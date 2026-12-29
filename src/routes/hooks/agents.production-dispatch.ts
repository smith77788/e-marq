/** Prepares paid made-to-measure jobs for approval and carries out approved ones. */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { authorizeAgentRequest } from "@/lib/acos/agentRuntime";
import {
  json,
  ProductionError,
  readJson,
  respond,
  runProductionSweep,
} from "@/lib/production/production.server";

export const Route = createFileRoute("/hooks/agents/production-dispatch")({
  server: {
    handlers: {
      POST: ({ request }) =>
        respond(async () => {
          const { tenant_id } = z
            .object({ tenant_id: z.string().uuid() })
            .parse(await readJson(request));
          const token = (request.headers.get("authorization") ?? "")
            .replace(/^Bearer\s+/i, "")
            .trim();
          const access = await authorizeAgentRequest(token, tenant_id);
          if ("error" in access) throw new ProductionError(access.error, access.status);
          return json({ ok: true, ...(await runProductionSweep(tenant_id)) });
        }),
    },
  },
});
