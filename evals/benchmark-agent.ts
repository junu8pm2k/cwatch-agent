import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { runAgent } from '@cwatch/server-core/runtime/agent';
import { PiModel } from '@cwatch/shared/agent/models';
import { ActionPolicy } from '@cwatch/shared/agent/core/permission-manager';
import { FileStore } from '@cwatch/shared/sessions/storage';
import { Trace, Redactor } from '@cwatch/shared/sessions/trace';
import { ToolRegistry } from '@cwatch/shared/tools/registry';
import { SkillStore } from '@cwatch/shared/skills/storage';
import { digest, fixturePath, loadSnapshots, skillProfile } from './benchmark-contract.ts';
import { loadAnalysisTestCases } from './analysis-tests.ts';
import { loadReviewTestCases } from './review-tests.ts';
import config from './config.json' with { type: 'json' };

const redactor = new Redactor([process.env.API_KEY ?? '']);
const fileDigest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

const profileSkillDirectories: Record<z.infer<typeof skillProfile>, string> = {
  'competitor-review': 'skills/competitor-review',
  'research-brief': 'examples/skills/research-brief',
  'competitor-analysis': 'skills/competitor-analysis',
};

function collectSkillFiles(directory: string, labelPrefix?: string): Array<{ key: string; path: string }> {
  const root = resolve(directory);
  if (!existsSync(root)) return [];
  if (statSync(root).isFile()) {
    const key = (labelPrefix ?? relative(process.cwd(), root)).replace(/\\/g, '/');
    return [{ key, path: root }];
  }
  const files: Array<{ key: string; path: string }> = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = labelPrefix
          ? `${labelPrefix}/${relative(root, full)}`
          : relative(process.cwd(), full);
        files.push({ key: rel.replace(/\\/g, '/'), path: full });
      }
    }
  };
  walk(root);
  return files;
}

function requestedResponseLimit(instruction: string) {
  const limits = new Set([...instruction.matchAll(/(?:回答|答复|回复)[，,]?\s*(?:总共\s*)?(?:不超过|不得超过|最多)\s*([1-9]\d{0,4})\s*(?:个字符|字符|字)(?=$|[\s，。；,.!?！？])/gu)]
    .map(match => Number(match[1])));
  const [limit] = limits;
  return limits.size === 1 && limit <= 32_000 ? limit : undefined;
}

const requestSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  input: z.string().trim().min(1).max(4000),
  fixture: z.string(),
  fixtureSha256: z.string().regex(/^[0-9a-f]{64}$/),
  profile: skillProfile.optional(),
  skillOverride: z.string().min(1).optional(),
  generalSkillOverride: z.string().min(1).optional(),
  workDir: z.string().min(1),
  traceFile: z.string().min(1),
});

function manifestSource(suite: string | undefined) {
  if (suite === 'review-tests') {
    const cases = loadReviewTestCases();
    const revision = digest(cases);
    return {
      dataset: { id: 'local-review-tests', name: 'local/competitor-review-tests', revision },
      suites: { 'review-tests': revision },
      cases,
    };
  }
  if (suite === 'analysis-tests') {
    const cases = loadAnalysisTestCases();
    const revision = digest(cases);
    return {
      dataset: { id: 'local-analysis-tests', name: 'local/competitor-analysis-tests', revision },
      suites: { 'analysis-tests': revision },
      cases,
    };
  }
  const { snapshots, cases } = loadSnapshots();
  return {
    dataset: snapshots[0].dataset,
    suites: Object.fromEntries(snapshots.map(({ suite: name, sha256 }) => [name, sha256])),
    cases,
  };
}

function resolveSkillHashes(cases: Array<{ profile?: z.infer<typeof skillProfile> }>, skillOverride?: string, generalSkillOverride?: string) {
  const entries = new Map<string, string>();
  const generalPath = generalSkillOverride ? resolve(generalSkillOverride) : resolve('skills/general-agent/SKILL.md');
  if (existsSync(generalPath)) {
    const key = generalSkillOverride ? 'override:general-agent/SKILL.md' : 'skills/general-agent/SKILL.md';
    entries.set(key, fileDigest(generalPath));
  }
  if (skillOverride === 'none') return Object.fromEntries(entries);
  if (skillOverride) {
    for (const file of collectSkillFiles(skillOverride, 'override:skill')) entries.set(file.key, fileDigest(file.path));
    return Object.fromEntries(entries);
  }
  const profiles = new Set(cases.flatMap(item => item.profile ? [item.profile] : []));
  if (!profiles.size) profiles.add('competitor-review');
  for (const profile of [...profiles].sort()) {
    for (const file of collectSkillFiles(profileSkillDirectories[profile])) entries.set(file.key, fileDigest(file.path));
  }
  return Object.fromEntries(entries);
}

async function main() {
  const command = process.argv[2];
  if (command === 'manifest') {
    const suite = process.argv[3];
    const skillOverride = process.env.BENCHMARK_SKILL_OVERRIDE?.trim() || undefined;
    const generalSkillOverride = process.env.BENCHMARK_GENERAL_SKILL_OVERRIDE?.trim() || undefined;
    const { dataset, suites, cases } = manifestSource(suite);
    const fixtures = [...new Set(cases.map(item => item.fixture))].sort();
    const materials = Object.fromEntries(fixtures.map(name => [name, readFileSync(fixturePath(name))]));
    console.log(JSON.stringify({
      dataset,
      suites,
      cases: cases.map(item => ({ ...item, material: materials[item.fixture].toString('utf8') })),
      fixtureHashes: Object.fromEntries(fixtures.map(name => [name, createHash('sha256').update(materials[name]).digest('hex')])),
      skillHashes: resolveSkillHashes(cases, skillOverride, generalSkillOverride),
      skillOverride: skillOverride ?? null,
      generalSkillOverride: generalSkillOverride ?? null,
      nodeVersion: process.version,
    }));
    return;
  }
  if (command !== 'run') throw Error('expected manifest or run');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const input = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const material = readFileSync(fixturePath(input.fixture));
  if (createHash('sha256').update(material).digest('hex') !== input.fixtureSha256) throw Error('benchmark fixture changed after manifest');
  const instruction = input.profile ? input.input + '\n\n【固定输入材料】\n' + material.toString('utf8').trim() : input.input;
  const responseCharacterLimit = requestedResponseLimit(input.input);
  if (instruction.length > 16000) throw Error('benchmark instruction and material exceed limit: ' + input.id);
  const workspace = join(input.workDir, 'workspace');
  const store = new FileStore(join(input.workDir, 'runtime'));
  mkdirSync(workspace);
  let userSkills;
  if (input.profile) {
    if (input.skillOverride !== 'none') {
      const targetDir = resolve(input.skillOverride ?? profileSkillDirectories[input.profile]);
      if (!existsSync(targetDir)) {
        throw Error(`Skill directory not found for profile ${input.profile}: ${targetDir} (pass --skill-dir <path|none> for baseline runs)`);
      }
      const skills = new SkillStore(workspace);
      const installed = skills.installDirectory(targetDir);
      userSkills = skills.select([installed.name]);
    }
  } else {
    writeFileSync(join(workspace, input.fixture), material, { flag: 'wx' });
  }
  const generalSkillPath = resolve(input.generalSkillOverride ?? 'skills/general-agent/SKILL.md');
  // The benchmark runner publishes the trace with evaluation scores.
  process.env.LANGFUSE_ENABLED = 'false';
  const model = PiModel.fromEnvironment({
    MODEL_PROVIDER: config.agent.provider,
    MODEL_ID: config.agent.model,
    BASE_URL: config.agent.baseUrl,
    API_KEY: process.env.API_KEY,
  }, {
    reasoningEffort: z.enum(['low', 'medium', 'high']).optional().parse(config.agent.reasoningEffort),
    providerMaxRetries: z.int().min(0).max(2).parse(config.agent.providerMaxRetries),
  });
  const registry = new ToolRegistry();
  const otelTraceFile = input.traceFile.endsWith('.json')
    ? input.traceFile.replace(/\.json$/, '.otel.json')
    : input.traceFile + '.otel.json';
  const since = performance.now();
  try {
    const result = await runAgent({ kind: 'agent', taskId: input.id, instruction, allowedSources: [], responseCharacterLimit },
      model, registry, store, 'live', {
        ...config.limits, workspaceRoot: workspace, sessionMemory: false, promptCache: 'none',
        userSkills, builtinTools: input.profile === undefined, otelTraceFile,
        skillPath: generalSkillPath, secrets: [process.env.API_KEY ?? ''],
      }, AbortSignal.timeout(config.limits.timeoutMs), new ActionPolicy('explore'));
    const trace = new Trace(store, input.id, result.runId, redactor).exportStructured();
    writeFileSync(input.traceFile, JSON.stringify(trace) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(redactor.clean({
      runId: result.runId, status: result.status, output: result.response ?? '',
      durationMs: Math.round(performance.now() - since), error: result.error ?? null,
    })));
  } finally {
    await registry.close();
  }
}

main().catch(error => {
  console.error(redactor.clean(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
