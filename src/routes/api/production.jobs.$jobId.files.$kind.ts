/**
 * GET /api/production/jobs/:jobId/files/:kind: files for a person to check
 * before approving. kind: model.stl, program.gcode, cover.dxf. Owner or admin only.
 */
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { toStl } from "@/lib/production/files";
import { insoleMesh } from "@/lib/production/insole";
import {
  compileApproved,
  loadJob,
  loadNode,
  ProductionError,
  requireAdmin,
  respond,
} from "@/lib/production/production.server";
import { FootMeasuresSchema } from "@/lib/production/schemas";

const Params = z.object({
  jobId: z.string().uuid(),
  kind: z.enum(["model.stl", "program.gcode", "cover.dxf"]),
});

export const Route = createFileRoute("/api/production/jobs/$jobId/files/$kind")({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        respond(async () => {
          const { jobId, kind } = Params.parse(params);
          const job = await loadJob(jobId);
          await requireAdmin(request, job.tenant_id);
          const node = job.node_id ? await loadNode(job.node_id, job.tenant_id) : null;
          if (!node) throw new ProductionError("not_compiled_yet", 409);
          const part = await compileApproved(job, node);
          const body =
            kind === "model.stl"
              ? toStl(insoleMesh(FootMeasuresSchema.parse(job.measures), part.insole))
              : kind === "program.gcode"
                ? part.slice.gcode
                : part.coverDxf;
          return new Response(body, {
            headers: {
              "Content-Type": kind === "model.stl" ? "model/stl" : "text/plain; charset=utf-8",
              "Content-Disposition": `attachment; filename="${job.side}-${jobId.slice(0, 8)}-${kind}"`,
              "Cache-Control": "no-store",
            },
          });
        }),
    },
  },
});
