import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isInvestigationTask, parseAgentTask, type ModelPort } from '@cwatch/core/types';
import { runAgent, type AgentRuntimeOptions } from '@cwatch/server-core/runtime/agent';
import { runInvestigation } from '@cwatch/server-core/runtime/investigation';
import { HARD_RULES, INVESTIGATION_RULES, loadAgentSkill, loadInvestigationSkill } from '@cwatch/shared/agent/core/prompt-builder';
import { FileStore } from '@cwatch/shared/sessions/storage';
import { loadSkillTool, SkillBodyReceipt } from '@cwatch/shared/skills/context';
import { parseSkill, SkillStore } from '@cwatch/shared/skills/storage';
import { ToolRegistry } from '@cwatch/shared/tools/registry';

type Scenario = {
  id: string;
  input: string;
  template: Record<string, unknown>;
  initialInstruction?: string;
  omit: string[];
  expectRejected: boolean;
  selectSkill: boolean;
};

const [outputRoot, delivery, skillPath] = process.argv.slice(2);
const scenarios: Scenario[] = JSON.parse(readFileSync(0, 'utf8'));
const skillFile = readFileSync(skillPath, 'utf8');
const target = parseSkill(skillFile);
const builtins = {
  'general-agent': { prefix: `${HARD_RULES}\n\nTASK SKILLS:\n`, load: loadAgentSkill },
  'competitor-investigation': { prefix: `${HARD_RULES}\n\n${INVESTIGATION_RULES}\n\nINVESTIGATION SKILL:\n`, load: loadInvestigationSkill },
};
if (delivery === 'builtin' && !Object.hasOwn(builtins, target.name)) {
  throw Error(`Unknown built-in Skill ${target.name}. Use on-demand delivery for installed Skills.`);
}
const customBuiltinPath = delivery === 'builtin' && skillPath !== resolve('skills', target.name, 'SKILL.md') ? skillPath : undefined;
const builtinPrompts = Object.entries(builtins).map(([name, { prefix, load }]) => ({
  name, text: prefix + load(name === target.name ? customBuiltinPath : undefined),
}));
const installed = delivery === 'on-demand' ? new SkillStore(outputRoot) : undefined;
installed?.installDocument(skillFile);

async function replay({ id, input, template, initialInstruction, omit, expectRejected, selectSkill }: Scenario) {
  const common = { ...template, taskId: id };
  const raw: Record<string, unknown> = template.kind === 'agent'
    ? { ...common, instruction: initialInstruction ?? input }
    : { ...common, researchBrief: { ...(template.researchBrief as object | undefined), focus: input } };
  for (const key of omit) {
    if (!Object.hasOwn(raw, key)) return { error: `Cannot omit an absent task field: ${key}` };
    delete raw[key];
  }
  let task;
  try { task = parseAgentTask(raw); }
  catch (error) {
    if (expectRejected && error instanceof Error && error.message.startsWith('needs_clarification:')) {
      return { actual: 'SKIP', observed: 'task_rejected' };
    }
    return { error: String(error) };
  }
  if (expectRejected) return { error: 'Expected the task to be rejected during validation' };
  const investigation = isInvestigationTask(task);
  if (investigation && initialInstruction) return { error: 'initialInstruction requires a general Agent task' };
  if (selectSkill && !installed) return { error: 'selectSkill requires on-demand delivery' };
  const builtinName = investigation ? 'competitor-investigation' : 'general-agent';
  const instruction = isInvestigationTask(task) ? task.researchBrief?.focus : task.instruction;
  const userSkills = installed?.select(selectSkill ? [target.name] : [], false, instruction);
  let observed: string | undefined;
  const loadAttempts = new Set<boolean>();
  const model: ModelPort = { decide: async request => {
    const evaluating = !initialInstruction || (request.state.userMessages?.length ?? 0) > 1;
    if (installed) {
      const entry = request.skillMetadata?.find(item => item.name === target.name);
      const loaded = entry?.loadedRef && request.state.observations.some(({ name, result }) => {
        if (name !== loadSkillTool) return false;
        const receipt = SkillBodyReceipt.safeParse(result);
        return receipt.success && receipt.data.name === target.name && receipt.data.version === entry.version && receipt.data.body === target.body;
      });
      if (entry && !loaded && !loadAttempts.has(evaluating)) {
        loadAttempts.add(evaluating);
        return { kind: 'call_tool', name: loadSkillTool, args: { name: target.name } };
      }
      if (evaluating) observed = loaded ? target.name : entry ? 'skill_body_missing' : 'skill_not_available';
    } else if (evaluating) {
      observed = builtinPrompts.find(prompt => request.stable.startsWith(prompt.text))?.name ?? 'unexpected_prompt';
    }
    return { kind: 'respond', text: 'Replay prompt captured.' };
  } };
  const registry = new ToolRegistry();
  const store = new FileStore(join(outputRoot, `case-${id}`));
  try {
    let message = input;
    const options: AgentRuntimeOptions = {
      userSkills,
      ...(builtinName === target.name && customBuiltinPath ? { skillPath: customBuiltinPath } : {}),
      ...(initialInstruction ? { nextUserMessage: async () => { const next = message; message = ''; return next || null; } } : {}),
    };
    const result = investigation
      ? await runInvestigation(task, model, registry, store, 'replay', options)
      : await runAgent(task, model, registry, store, 'replay', options);
    if (!observed) return { error: result.error ?? 'No model prompt was captured' };
    if (observed === 'unexpected_prompt' || observed === 'skill_body_missing') return { error: observed };
    // Replay observes activation and stops before the investigation stages run.
    return { actual: observed === target.name ? 'TRIGGER' : 'SKIP', observed };
  } finally { await registry.close(); }
}

const results = [];
for (const scenario of scenarios) results.push(await replay(scenario));
console.log(JSON.stringify(results));
