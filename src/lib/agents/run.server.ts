/** Збирає вхідні дані з бази й запускає агентів. Уся логіка рішень — у core та growth. */
import type { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Json, Tables } from "@/integrations/supabase/types";
import {
  failAgentRun,
  finishAgentRun,
  startAgentRun,
  type AuthContext,
} from "@/lib/acos/agentRuntime";
import { runAiTask } from "@/lib/ai/router";
import type { AgentAnalysisFocus, Candidate, GrowthAgent } from "./core/agent";
import { buildBrandMemory, MEMORY_WINDOW_DAYS, type BrandPreference } from "./core/brandMemory";
import {
  agentTypeSchema,
  proposalActionSchema,
  type AgentType,
  type ProposalDraft,
} from "./core/contracts";
import { copySchema } from "./core/copywriter";
import { handledKeys } from "./core/handledKeys";
import { runAgent, type AgentReport } from "./core/orchestrator";
import type { AgentSummary } from "./core/summary";
import { GROWTH_AGENTS } from "./growth/registry";
import { checkBeforeSaving } from "./guard.server";
import { loadAgentSummary } from "./summary.server";

/** Власник чекає біля екрана, а нічний запуск може витратити більше часу. */
const COPY_DEADLINE_MS = { manual: 25_000, cron: 60_000 };

export async function runGrowthAgents(tenantId: string, auth: AuthContext): Promise<AgentReport[]> {
  const loaded = await loadAgentSummary(tenantId);
  const agents = GROWTH_AGENTS.filter((a) => loaded.toggles[a.type] !== false);
  if (agents.length === 0) return [];
  const [preferences, handled] = await Promise.all([
    loadPreferences(tenantId),
    loadHandledKeys(tenantId),
  ]);
  return Promise.all(
    agents.map((agent) => runRecorded(agent, loaded, preferences, handled, auth, tenantId)),
  );
}

async function runRecorded(
  agent: GrowthAgent,
  loaded: { summary: AgentSummary | null; reason: string | null },
  preferences: BrandPreference[],
  handled: Set<string>,
  auth: AuthContext,
  tenantId: string,
): Promise<AgentReport> {
  const handle = await startAgentRun(`growth.${agent.type}`, tenantId, auth);
  if (!loaded.summary) {
    const notes = [`insufficient_data: ${loaded.reason ?? "замало продажів"}`];
    await finishAgentRun(handle, 0, { status: "insufficient_data", notes });
    return {
      agent: agent.type,
      status: "insufficient_data",
      created: [],
      duplicates: 0,
      notes,
      usedAi: false,
      usedMemory: 0,
    };
  }
  const background = auth.kind === "cron";
  const report = await runAgent(agent, loaded.summary, preferences, handled, new Date(), {
    writeCopy: async ({ agent: type, task, system, user }) => {
      const r = await runAiTask({
        tenantId,
        task,
        system,
        user,
        schema: copySchema,
        agent: `growth.${type}`,
        background,
        deadlineMs: background ? COPY_DEADLINE_MS.cron : COPY_DEADLINE_MS.manual,
      });
      return r.ok ? r.data : null;
    },
    check: (draft) => checkBeforeSaving(tenantId, draft),
    save: (draft, facts) => saveProposal(tenantId, draft, facts),
  });
  if (report.status === "failed") await failAgentRun(handle, new Error(report.error));
  else {
    await finishAgentRun(handle, report.created.length, {
      proposal_ids: report.created,
      duplicates: report.duplicates,
      notes: report.notes,
      used_ai: report.usedAi,
      memory_decisions: report.usedMemory,
    });
  }
  return report;
}

export async function saveProposal(
  tenantId: string,
  draft: ProposalDraft,
  facts: Candidate["facts"],
): Promise<string | null> {
  const { data, error } = await supabaseAdmin.rpc("create_agent_proposal", {
    _tenant_id: tenantId,
    _draft: draft as Json,
    _facts: facts,
  });
  if (error) throw new Error(`create_agent_proposal: ${error.message}`);
  return data;
}

/** Одна знахідка на запит власника. Рядок — чому пропонувати нічого. */
export async function analyzeOne(
  tenantId: string,
  agent: GrowthAgent,
  focus: AgentAnalysisFocus,
): Promise<Candidate | { rejected: string[] }> {
  const [{ summary, reason }, preferences] = await Promise.all([
    loadAgentSummary(tenantId),
    loadPreferences(tenantId),
  ]);
  if (!summary) return { rejected: [reason ?? "Замало продажів для розрахунку"] };
  const now = new Date();
  const memory = buildBrandMemory(preferences, agent.type, now);
  const { candidates, skipped } = agent.analyze(summary, memory, now, focus);
  if (candidates.length === 0) return { rejected: skipped };
  const violations = await checkBeforeSaving(tenantId, candidates[0].draft);
  return violations.length > 0 ? { rejected: violations } : candidates[0];
}

export async function recoverStuckProposals(): Promise<number> {
  const { data, error } = await supabaseAdmin.rpc("recover_stuck_proposals");
  if (error) throw error;
  return data;
}

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

async function loadPreferences(tenantId: string): Promise<BrandPreference[]> {
  const { data, error } = await supabaseAdmin
    .from("brand_preferences")
    .select(
      "agent_type, action_type, signal, reason, discount_pct, product_ids, message_template, title, created_at",
    )
    .eq("tenant_id", tenantId)
    .gte("created_at", daysAgo(MEMORY_WINDOW_DAYS))
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  return data.flatMap((r) => toPreference(r) ?? []);
}

function toPreference(
  r: Omit<Tables<"brand_preferences">, "id" | "tenant_id" | "proposal_id" | "decided_by">,
): BrandPreference | null {
  const agent = parsed(agentTypeSchema, r.agent_type);
  const action = parsed(proposalActionSchema, r.action_type);
  // Рішення щодо дій, яких ця версія не знає, не мають ламати запуск.
  if (!agent || !action) return null;
  if (r.signal !== "APPROVED" && r.signal !== "REJECTED" && r.signal !== "ROLLED_BACK") return null;
  const { agent_type: _a, action_type: _t, signal, ...rest } = r;
  return { ...rest, agent_type: agent, action, signal };
}

function parsed<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> | null {
  const r = schema.safeParse(value);
  return r.success ? r.data : null;
}

async function loadHandledKeys(tenantId: string): Promise<Set<string>> {
  const { data, error } = await supabaseAdmin
    .from("agent_proposals")
    .select("dedup_key, action_type, status, execution_status, expires_at, decided_at")
    .eq("tenant_id", tenantId)
    .gte("created_at", daysAgo(60))
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) throw error;
  return handledKeys(data, new Date());
}

export type AgentToggles = Partial<Record<AgentType, boolean>>;
