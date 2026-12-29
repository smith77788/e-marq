/**
 * Оркестратор: сводка + памʼять бренду → агенти → тексти → перевірки → agent_proposals.
 * Усі зовнішні залежності передаються ззовні, тож логіка тестується без мережі й БД.
 * Збій одного агента не зупиняє інших.
 */
import type { AgentAiTask, Candidate, GrowthAgent } from "./agent";
import { buildBrandMemory, type BrandPreference } from "./brandMemory";
import { proposalDraftSchema, type AgentType, type ProposalDraft } from "./contracts";
import { applyCopy, buildSystemPrompt, buildUserPrompt, type CopyResult } from "./copywriter";
import type { AgentSummary } from "./summary";

export const MAX_CARDS_PER_AGENT = 3;

export type OrchestratorDeps = {
  marketBlock?: string;
  /** null — LLM вимкнено, недоступний або вичерпано бюджет: працюємо з чернетками. */
  writeCopy(input: {
    agent: AgentType;
    task: AgentAiTask;
    system: string;
    user: string;
  }): Promise<CopyResult | null>;
  /** Порожній список — пропозицію можна зберігати. */
  check(draft: ProposalDraft): Promise<string[]>;
  /** null — така сама картка вже відкрита (паралельний запуск). */
  save(draft: ProposalDraft, facts: Candidate["facts"]): Promise<string | null>;
};

export type AgentReport = {
  agent: AgentType;
  status: "ok" | "failed" | "insufficient_data";
  created: string[];
  duplicates: number;
  notes: string[];
  usedAi: boolean;
  usedMemory: number;
  error?: string;
};

export async function runAgent(
  agent: GrowthAgent,
  summary: AgentSummary,
  preferences: readonly BrandPreference[],
  /** dedup_key карток, які вже чекають рішення або вирішені нещодавно. */
  handledKeys: ReadonlySet<string>,
  now: Date,
  deps: OrchestratorDeps,
): Promise<AgentReport> {
  const report: AgentReport = {
    agent: agent.type,
    status: "ok",
    created: [],
    duplicates: 0,
    notes: [],
    usedAi: false,
    usedMemory: 0,
  };
  try {
    const memory = buildBrandMemory(preferences, agent.type, now);
    report.usedMemory = memory.decisions;
    const { candidates, skipped } = agent.analyze(summary, memory, now);
    report.notes.push(...skipped);
    // До LLM, щоб не витрачати токени на те, що власник уже бачив.
    const fresh = candidates.filter((c) => !handledKeys.has(c.draft.dedup_key));
    report.duplicates = candidates.length - fresh.length;
    const shortlist = fresh.slice(0, MAX_CARDS_PER_AGENT);
    if (shortlist.length === 0) return report;

    const copy = await deps.writeCopy({
      agent: agent.type,
      task: agent.aiTask,
      system: buildSystemPrompt(agent, summary.brand_name, memory, deps.marketBlock),
      user: buildUserPrompt(shortlist),
    });
    report.usedAi = copy !== null;

    for (const { candidate, drafts } of plan(shortlist, copy, report.notes, deps.marketBlock)) {
      let saved = false;
      for (const draft of drafts) {
        const violations = await validate(draft, deps);
        if (violations.length > 0) {
          report.notes.push(`${draft.title}: ${violations.join("; ")}`);
          continue;
        }
        const id = await deps.save(draft, candidate.facts);
        if (id) report.created.push(id);
        else report.duplicates++;
        saved = true;
        break;
      }
      if (!saved) report.notes.push(`Не збережено: ${candidate.draft.dedup_key}`);
    }
  } catch (e) {
    report.status = "failed";
    report.error = e instanceof Error ? e.message : String(e);
  }
  return report;
}

/** Для кожного кандидата: спершу текст LLM, потім розрахована чернетка. */
function plan(
  shortlist: readonly Candidate[],
  copy: CopyResult | null,
  notes: string[],
  marketBlock?: string,
): Array<{ candidate: Candidate; drafts: ProposalDraft[] }> {
  if (!copy) return shortlist.map((candidate) => ({ candidate, drafts: [candidate.draft] }));
  const out: Array<{ candidate: Candidate; drafts: ProposalDraft[] }> = [];
  const seen = new Set<number>();
  for (const p of copy.proposals) {
    const candidate = shortlist[p.index];
    if (!candidate || seen.has(p.index)) continue;
    seen.add(p.index);
    const edited = applyCopy(candidate, p, marketBlock);
    if (!edited) notes.push(`Текст LLM відхилено, взято чернетку: ${candidate.draft.dedup_key}`);
    out.push({ candidate, drafts: edited ? [edited, candidate.draft] : [candidate.draft] });
  }
  for (const d of copy.declined) {
    if (!shortlist[d.index] || seen.has(d.index)) continue;
    seen.add(d.index);
    notes.push(`Відхилено за памʼяттю бренду: ${d.reason}`);
  }
  // Забутий моделлю кандидат не зникає мовчки.
  shortlist.forEach((candidate, i) => {
    if (!seen.has(i)) out.push({ candidate, drafts: [candidate.draft] });
  });
  return out;
}

async function validate(draft: ProposalDraft, deps: OrchestratorDeps): Promise<string[]> {
  const parsed = proposalDraftSchema.safeParse(draft);
  if (!parsed.success) {
    return parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  }
  return deps.check(parsed.data);
}
