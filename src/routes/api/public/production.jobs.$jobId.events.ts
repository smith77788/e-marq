/**
 * POST /api/public/production/jobs/:jobId/events: the workshop reports progress.
 *   {type:"started", operatorConfirmed:true}   a person checked the machine
 *   {type:"inspection", report:{outlineMm, maxThicknessMm}}   camera measurements
 *   {type:"failed", reason}
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/types";
import { clientIp, createIpRateLimiter } from "@/lib/http/rateLimit";
import { buildInsole } from "@/lib/production/insole";
import { inspectPart } from "@/lib/production/inspection";
import {
  json,
  loadJob,
  ProductionError,
  readJson,
  requireNode,
  respond,
} from "@/lib/production/production.server";
import { FootMeasuresSchema, NodeEventSchema } from "@/lib/production/schemas";

type Status = Database["public"]["Enums"]["production_job_status"];
type Update = Database["public"]["Tables"]["production_jobs"]["Update"];
const limiter = createIpRateLimiter({ limit: 60 });

export const Route = createFileRoute("/api/public/production/jobs/$jobId/events")({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        respond(async () => {
          if (!limiter.check(clientIp(request))) throw new ProductionError("rate_limited", 429);
          const node = await requireNode(request);
          const jobId = z.string().uuid().parse(params.jobId);
          const event = NodeEventSchema.parse(await readJson(request));
          const job = await loadJob(jobId);
          // Same answer for a missing job and for another workshop's job.
          if (job.node_id !== node.id) throw new ProductionError("production_job_not_found", 404);

          let from: Status[];
          let change: Update;
          if (event.type === "started") {
            from = ["OFFERED"];
            change = { status: "PRODUCING" };
          } else if (event.type === "failed") {
            from = ["OFFERED", "PRODUCING"];
            change = { status: "FAILED", failure_reason: event.reason };
          } else {
            from = ["PRODUCING"];
            if (job.status !== "PRODUCING") throw new ProductionError("wrong_job_status", 409);
            const result = inspectPart(
              buildInsole(FootMeasuresSchema.parse(job.measures)),
              event.report,
            );
            const status = ({ pass: "COMPLETED", review: "NEEDS_REVIEW", fail: "FAILED" } as const)[
              result.verdict
            ];
            change = {
              status,
              inspection: result,
              failure_reason: status === "FAILED" ? "inspection_failed" : null,
            };
          }
          const { data, error } = await supabaseAdmin
            .from("production_jobs")
            .update(change)
            .eq("id", jobId)
            .eq("node_id", node.id)
            .in("status", from)
            .select("status, inspection");
          if (error) throw new Error(error.message);
          if (data.length === 0) throw new ProductionError("wrong_job_status", 409);
          return json({ status: data[0].status, inspection: data[0].inspection });
        }),
    },
  },
});
