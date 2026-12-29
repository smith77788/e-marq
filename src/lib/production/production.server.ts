/** Production jobs on the server: create, compile, choose a workshop, dispatch after approval. */
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database, Json } from "@/integrations/supabase/types";
import { toDxf } from "./files";
import { checkGcode } from "./gcodeCheck";
import { buildInsole, type Insole } from "./insole";
import { chooseNode, type Destination, type NodeFacts } from "./nodes";
import { sealRecipe } from "./recipe";
import {
  FootMeasuresSchema,
  MachineSchema,
  MaterialSchema,
  NodePublicKeySchema,
  type FootMeasures,
  type Machine,
  type MaterialId,
} from "./schemas";
import { sliceInsole, type SliceResult } from "./slicer";

type JobRow = Database["public"]["Tables"]["production_jobs"]["Row"];
type NodeRow = Database["public"]["Tables"]["production_nodes"]["Row"];

const BATCH = 10; // compiling one part takes up to a second of CPU
const ABANDONED_DAYS = 30;

export class ProductionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Turns expected failures into a clear answer and hides unexpected ones. */
export async function respond(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof ProductionError) return json({ error: e.message }, e.status);
    if (e instanceof z.ZodError) {
      return json(
        {
          error: "invalid_request",
          issues: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        400,
      );
    }
    console.error("[production]", e instanceof Error ? e.message : "unknown error");
    return json({ error: "internal_error" }, 500);
  }
}

export async function readJson(request: Request, maxBytes = 300_000): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new ProductionError("body_required", 400);
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ProductionError("body_too_large", 413);
    }
    body += decoder.decode(part.value, { stream: true });
  }
  try {
    return JSON.parse(body + decoder.decode());
  } catch {
    throw new ProductionError("invalid_json", 400);
  }
}

type DbResult<T> = { data: T; error: null } | { data: null; error: { message: string } };
/** For maybeSingle(): a missing row is a normal answer. */
function orNull<T>(res: { data: T; error: { message: string } | null }): T | null {
  if (res.error) throw new Error(res.error.message);
  return res.data;
}
function must<T>(res: DbResult<T>): T {
  if (res.error !== null) throw new Error(res.error.message);
  return res.data;
}

export async function sha256Hex(input: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Access --------------------------------------------------------------------

/** The signed-in user must be an owner or admin of the workspace. */
export async function requireAdmin(request: Request, tenantId: string): Promise<string> {
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
  if (!token) throw new ProductionError("sign_in_required", 401);
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new ProductionError("server_not_configured", 500);
  const client = createClient<Database>(url, key, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw new ProductionError("sign_in_required", 401);
  const admin = await client.rpc("is_tenant_admin", { _tenant_id: tenantId });
  if (admin.error || !admin.data) throw new ProductionError("workspace_admin_required", 403);
  return data.user.id;
}

const NODE_TOKEN = /^marq_node_([0-9a-f]{12})_([0-9a-f]{64})$/;

export async function mintNodeToken() {
  const hex = (n: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  const prefix = hex(6);
  const token = `marq_node_${prefix}_${hex(32)}`;
  return { token, prefix, hash: await sha256Hex(token) };
}

/** Identifies the workshop by its token. */
export async function requireNode(request: Request): Promise<NodeRow> {
  const token =
    /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
  const prefix = NODE_TOKEN.exec(token)?.[1];
  if (!prefix) throw new ProductionError("invalid_node_token", 401);
  const node = orNull(
    await supabaseAdmin
      .from("production_nodes")
      .select("*")
      .eq("token_prefix", prefix)
      .maybeSingle(),
  );
  // Comparing hashes of a 256-bit random token gives nothing away through timing.
  if (!node || node.token_hash !== (await sha256Hex(token)))
    throw new ProductionError("invalid_node_token", 401);
  if (!node.is_active) throw new ProductionError("node_disabled", 403);
  return node;
}

// Compilation ----------------------------------------------------------------

export type CompiledPart = {
  insole: Insole;
  slice: SliceResult;
  coverDxf: string;
  designHash: string;
};

/** Measurements to checked machine files. Throws if the program fails the safety check. */
export async function compilePart(
  measures: FootMeasures,
  machine: Machine,
  material: MaterialId,
): Promise<CompiledPart> {
  const insole = buildInsole(measures);
  const slice = sliceInsole(insole, machine, material);
  const check = checkGcode(slice.gcode, machine, material);
  if (!check.ok) {
    console.error("[production] G-code refused:", check.problems.join("; "));
    throw new ProductionError("gcode_safety_check_failed", 500);
  }
  const coverDxf = toDxf(insole.outline);
  return { insole, slice, coverDxf, designHash: await sha256Hex(`${slice.gcode}\n${coverDxf}`) };
}

export async function loadJob(jobId: string): Promise<JobRow> {
  const job = orNull(
    await supabaseAdmin.from("production_jobs").select("*").eq("id", jobId).maybeSingle(),
  );
  if (!job) throw new ProductionError("production_job_not_found", 404);
  return job;
}

export async function loadNode(nodeId: string, tenantId: string): Promise<NodeRow | null> {
  return orNull(
    await supabaseAdmin
      .from("production_nodes")
      .select("*")
      .eq("id", nodeId)
      .eq("tenant_id", tenantId)
      .maybeSingle(),
  );
}

/** Rebuilds exactly the files that were shown for approval. */
export async function compileApproved(job: JobRow, node: NodeRow): Promise<CompiledPart> {
  if (!job.measures) throw new ProductionError("measures_already_deleted", 410);
  const part = await compilePart(
    FootMeasuresSchema.parse(job.measures),
    MachineSchema.parse(node.machine),
    MaterialSchema.parse(job.material),
  );
  if (part.designHash !== job.design_hash) throw new ProductionError("design_changed", 409);
  return part;
}

// Sweep ----------------------------------------------------------------------

export type SweepReport = {
  proposed: number;
  dispatched: number;
  recalled: number;
  cancelled: number;
  waiting: number;
  errors: number;
};

const AddressSchema = z
  .object({
    country: z.string().optional(),
    city: z.string().optional(),
    cityName: z.string().optional(),
  })
  .passthrough();

function destinationOf(address: Json | null): Destination {
  const a = AddressSchema.safeParse(address);
  if (!a.success) return { country: null, city: null };
  const country = a.data.country?.trim().toUpperCase();
  return {
    country: country && /^[A-Z]{2}$/.test(country) ? country : null,
    city: a.data.cityName ?? a.data.city ?? null,
  };
}

async function loadNodes(tenantId: string): Promise<(NodeFacts & { name: string })[]> {
  const rows = must(
    await supabaseAdmin.from("production_nodes").select("*").eq("tenant_id", tenantId),
  );
  const open = must(
    await supabaseAdmin
      .from("production_jobs")
      .select("node_id")
      .eq("tenant_id", tenantId)
      .in("status", ["WAITING_APPROVAL", "OFFERED", "PRODUCING"]),
  );
  return rows.map((n) => ({
    id: n.id,
    name: n.name,
    country: n.country,
    city: n.city,
    machine: MachineSchema.parse(n.machine),
    isActive: n.is_active,
    hasKey: n.public_key !== null,
    lastSeenAt: n.last_seen_at,
    openJobs: open.filter((j) => j.node_id === n.id).length,
  }));
}

async function setQueued(job: JobRow, waitingFor: string) {
  if (job.waiting_for === waitingFor) return;
  must(
    await supabaseAdmin
      .from("production_jobs")
      .update({ waiting_for: waitingFor })
      .eq("id", job.id)
      .eq("status", "QUEUED"),
  );
}

async function cancel(job: JobRow, reason: string) {
  must(
    await supabaseAdmin
      .from("production_jobs")
      .update({ status: "CANCELLED", failure_reason: reason })
      .eq("id", job.id)
      .eq("status", job.status),
  );
}

async function proposeQueued(tenantId: string, report: SweepReport) {
  const jobs = must(
    await supabaseAdmin
      .from("production_jobs")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("status", "QUEUED")
      .order("updated_at")
      .limit(BATCH),
  );
  if (jobs.length === 0) return;
  const orders = must(
    await supabaseAdmin
      .from("orders")
      .select("id, status, shipping_address")
      .eq("tenant_id", tenantId)
      .in(
        "id",
        jobs.map((j) => j.order_id),
      ),
  );
  const nodes = await loadNodes(tenantId);
  for (const job of jobs) {
    try {
      const order = orders.find((o) => o.id === job.order_id);
      const tooOld = Date.now() - Date.parse(job.created_at) > ABANDONED_DAYS * 86_400_000;
      if (!order || order.status === "cancelled" || order.status === "refunded") {
        await cancel(job, "order_cancelled");
        report.cancelled++;
        continue;
      }
      if (tooOld) {
        await cancel(job, "abandoned");
        report.cancelled++;
        continue;
      }
      if (order.status !== "paid") {
        await setQueued(job, "not_paid");
        report.waiting++;
        continue;
      }
      const measures = FootMeasuresSchema.parse(job.measures);
      const material = MaterialSchema.parse(job.material);
      const choice = chooseNode(
        nodes,
        buildInsole(measures),
        material,
        destinationOf(order.shipping_address),
        new Date(),
      );
      if (choice.status === "none") {
        await setQueued(job, choice.reason);
        report.waiting++;
        continue;
      }
      const node = nodes.find((n) => n.id === choice.nodeId);
      if (!node) throw new Error("chosen node disappeared");
      const part = await compilePart(measures, node.machine, material);
      const estimate = {
        length_mm: Math.round(part.insole.lengthMm * 10) / 10,
        width_mm: Math.round(part.insole.widthMm * 10) / 10,
        thickness_mm: Math.round(part.insole.maxHeightMm * 10) / 10,
        grams: Math.round(part.slice.grams),
        minutes: Math.round(part.slice.minutes),
        layers: part.slice.layers,
      };
      const side = job.side === "left" ? "ліва" : "права";
      const proposalId = must(
        await supabaseAdmin.rpc("propose_production_job", {
          _job_id: job.id,
          _node_id: node.id,
          _design_hash: part.designHash,
          _estimate: estimate,
          _title: `Виготовити стельку (${side}) у майстерні «${node.name}»`,
          _summary:
            `Замовлення оплачено. Розрахунок: друк приблизно ${estimate.minutes} хв, ${estimate.grams} г матеріалу. ` +
            "Після схвалення майстерня отримає зашифрований файл. Скасувати можна, доки друк не почався.",
          // No body measurements or part sizes here: proposals are copied to the audit log.
          _evidence: {
            order_id: job.order_id,
            node_id: node.id,
            proximity: choice.proximity,
            grams: estimate.grams,
            minutes: estimate.minutes,
            gcode_check: "passed",
          },
        }),
      );
      if (proposalId) {
        node.openJobs++;
        report.proposed++;
      }
    } catch (e) {
      report.errors++;
      console.error(
        `[production] job ${job.id}:`,
        e instanceof Error ? e.message : "unknown error",
      );
    }
  }
}

async function carryOutDecisions(tenantId: string, report: SweepReport) {
  const jobs = must(
    await supabaseAdmin
      .from("production_jobs")
      .select("*")
      .eq("tenant_id", tenantId)
      .eq("status", "WAITING_APPROVAL")
      .order("created_at")
      .limit(100),
  );
  const ids = jobs.flatMap((j) => (j.proposal_id ? [j.proposal_id] : []));
  if (ids.length === 0) return;
  const proposals = must(
    await supabaseAdmin
      .from("agent_proposals")
      .select("id, status, execution_status, expires_at")
      .eq("tenant_id", tenantId)
      .in("id", ids),
  );
  let compiled = 0;
  for (const job of jobs) {
    const p = proposals.find((x) => x.id === job.proposal_id);
    try {
      if (
        !p ||
        p.status === "REJECTED" ||
        (p.status === "PENDING" && Date.parse(p.expires_at) <= Date.now())
      ) {
        await cancel(job, p?.status === "REJECTED" ? "rejected_by_owner" : "approval_expired");
        report.cancelled++;
        continue;
      }
      if (p.status !== "APPROVED" || p.execution_status !== "NOT_STARTED" || compiled >= BATCH)
        continue;
      compiled++;

      const order = orNull(
        await supabaseAdmin
          .from("orders")
          .select("status")
          .eq("id", job.order_id)
          .eq("tenant_id", tenantId)
          .maybeSingle(),
      );
      const node = job.node_id ? await loadNode(job.node_id, tenantId) : null;
      let problem: string | null = null;
      let sealed: Json = null;
      if (order?.status !== "paid") problem = "order_not_paid";
      else if (!node?.is_active || !node.public_key) problem = "node_unavailable";
      else {
        try {
          const part = await compileApproved(job, node);
          sealed = await sealRecipe(
            {
              jobId: job.id,
              designHash: part.designHash,
              material: job.material,
              gcode: part.slice.gcode,
              coverDxf: part.coverDxf,
              expected: {
                lengthMm: part.insole.lengthMm,
                widthMm: part.insole.widthMm,
                maxThicknessMm: part.insole.maxHeightMm,
                grams: part.slice.grams,
                minutes: part.slice.minutes,
              },
            },
            node.id,
            NodePublicKeySchema.parse(node.public_key),
          );
        } catch (e) {
          if (!(e instanceof ProductionError)) throw e;
          problem = e.message;
        }
      }
      const done = must(
        await supabaseAdmin.rpc("dispatch_production_job", {
          _proposal_id: p.id,
          _sealed_recipe: sealed,
          _error: problem ?? undefined,
        }),
      );
      if (done && problem) report.cancelled++;
      else if (done) report.dispatched++;
    } catch (e) {
      report.errors++;
      console.error(
        `[production] job ${job.id}:`,
        e instanceof Error ? e.message : "unknown error",
      );
    }
  }
}

async function carryOutRecalls(tenantId: string, report: SweepReport) {
  const rows = must(
    await supabaseAdmin
      .from("agent_proposals")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("action_type", "production.dispatch")
      .eq("execution_status", "ROLLING_BACK")
      .limit(100),
  );
  for (const { id } of rows) {
    if (must(await supabaseAdmin.rpc("rollback_production_dispatch", { _proposal_id: id })))
      report.recalled++;
  }
}

/** Moves every job of one workspace as far as payment and approvals allow. Safe to repeat. */
export async function runProductionSweep(tenantId: string): Promise<SweepReport> {
  const report: SweepReport = {
    proposed: 0,
    dispatched: 0,
    recalled: 0,
    cancelled: 0,
    waiting: 0,
    errors: 0,
  };
  await carryOutRecalls(tenantId, report);
  await carryOutDecisions(tenantId, report);
  await proposeQueued(tenantId, report);
  return report;
}
