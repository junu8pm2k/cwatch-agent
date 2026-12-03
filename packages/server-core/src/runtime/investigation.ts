import { parseTask, type Plan } from '@cwatch/core/types';
import { loadInvestigationSkill } from '@cwatch/shared/agent/core/prompt-builder';
import { runTask, type AgentRuntimeOptions } from './task-runtime.ts';
import { InvestigationWorkflow } from './investigation-workflow.ts';
export { replayState, type RunResult } from './task-runtime.ts';
export interface RuntimeOptions extends AgentRuntimeOptions { onPlanSubmitted?: (plan: Plan, path: string, signal: AbortSignal) => Promise<void | { feedback: string }> }
const trackedGuidance = `

## Tracked investigation

Wait for save_plan to return submitted=true. Use unique question IDs and set candidatesRequired for distinct readable URLs. The host copies specified sources and their policy into the saved plan.

Attempt specified URLs first. Use questionId or questionIds for direct fetches and questionId plus strategy for searches. In only mode use exactly one matching site:HOST/PATH filter per search. Independent searches may be grouped and execute in order. Fetch useful results in a later turn. The host attributes fetched search hits automatically. Use collection_status for pending gates and record failed or empty reads as gaps. After coverage is met, a material cross-check can still use any remaining search allowance. For extracts, use a verbatim byline for a named author role and omit authorship or use role="unknown" on non-forum pages without a byline.

After analyze, immediately submit one finding per planned question using its claims and gaps. Review every question across all six dimensions and give a correction for each issue. Propose at most one in-scope URL or new query to resolve a material gap. If review authorizes a recheck, repeat analyze, submit_analysis, and review after it. Pass exactly the reviewed approvedClaimIds to draft. The host writes the narrative from those reviewed findings.`;
/** The investigation is an optional domain template over the common task runtime. */
export function runInvestigation(rawTask: unknown, model: Parameters<typeof runTask>[1], registry: Parameters<typeof runTask>[2], store: Parameters<typeof runTask>[3], mode: 'live' | 'replay', options: RuntimeOptions = {}, signal = new AbortController().signal, policy?: Parameters<typeof runTask>[8], approvals?: Parameters<typeof runTask>[9]) {
  const task = parseTask(rawTask);
  return runTask(task, model, registry, store, mode, options, context => {
    const wrappedOptions: RuntimeOptions = options.onPlanSubmitted ? {
      ...options,
      ...context.options,
      onPlanSubmitted: async (plan, path, planSignal) => {
        context.pauseTimeout();
        try { return await options.onPlanSubmitted!(plan, path, planSignal); }
        finally { context.resumeTimeout(); }
      },
    } : { ...options, ...context.options };
    const workflow = new InvestigationWorkflow(task, context.state, registry, store, context.trace, mode, wrappedOptions, context.transcript, context.workingState, context.memory, context.toolBudgets, context.skillRuntime);
    return { slug: 'workflow', channel: 'workflow', client: workflow, gaps: workflow.gaps, checkpoint: workflow,
      skill: () => loadInvestigationSkill(options.skillPath), skillPath: options.skillPath ?? 'skills/competitor-investigation/SKILL.md', skillName: 'competitor-investigation',
      ...(task.evidencePolicy ? { skillAppendix: trackedGuidance } : {}),
      completionInstruction: 'Do not collect evidence until workflow__save_plan returns submitted=true. If that host tool returns revision_requested, apply its feedback field as the user’s plan revision request within the confirmed task scope, then resubmit the revised plan for approval. Do not finish before workflow__draft succeeded.' + (task.evidencePolicy ? ' Use the tracked workflow: save_plan with questions, directly fetch specified sources (passing questionId/questionIds when applicable), search with questionId and strategy, fetch useful pages, analyze, submit_analysis, review all six dimensions, and draft exactly the approvedClaimIds.' : ''),
      checkPrerequisites: (binding, input) => {
        if (binding.action !== 'collect') return { allowed: true };
        const reason = !workflow.submitted ? 'plan_required_before_collection'
          : workflow.analyzed && !workflow.canReworkCollect() ? 'collection_after_analysis_requires_new_run'
            : workflow.guardCollection(binding.proxy_name, input);
        return reason ? { allowed: false, blockReason: reason } : { allowed: true };
      },
      onObservation: (name, result, args) => workflow.observeCollection(name, result, args),
      stage: () => workflow.stage(),
      activity: () => workflow.activity(),
      compactionHandoff: () => workflow.compactionHandoff(),
      ...(task.evidencePolicy ? { savedDraft: () => workflow.drafted ? workflow.report : undefined } : {}),
      finish: () => { if (!workflow.drafted) throw new Error('no_progress: response_before_verified_draft');
        return { status: workflow.gaps.length || workflow.review.decision !== 'accept' ? 'partial' : 'complete', report: workflow.report }; },
    };
  }, signal, policy, approvals);
}
