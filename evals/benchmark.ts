import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { z } from 'zod';
import { readLangfuseConfig } from '@cwatch/shared/config/langfuse';
import { Redactor } from '@cwatch/shared/sessions/trace';
import { loadAnalysisTestCases } from './analysis-tests.ts';
import { readJson } from './benchmark-contract.ts';
import { publishBenchmark } from './benchmark-publish.ts';
import { loadReviewTestCases } from './review-tests.ts';

const [mode, ...args] = process.argv.slice(2);

const reportSchema = z.object({
  scoring: z.object({ trialsPerCase: z.int().positive() }),
  summary: z.object({
    expected: z.int().positive(),
    executed: z.int().nonnegative(),
    passed: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    errors: z.int().nonnegative(),
    complete: z.boolean(),
  }),
  cases: z.array(z.object({
    caseId: z.string(), status: z.enum(['pass', 'fail', 'error']), error: z.string().optional(),
    score: z.number().nullable(), trials: z.array(z.object({ status: z.enum(['pass', 'fail', 'error']), score: z.number().nullable() })),
  })),
});

function run(command: string, parameters: string[], env = process.env) {
  const result = spawnSync(command, parameters, { env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status === null) throw Error(command + ' terminated by ' + result.signal);
  return result.status;
}

function runPython(parameters: string[], env: NodeJS.ProcessEnv) {
  const customPython = process.env.BENCHMARK_PYTHON?.trim();
  if (customPython) {
    const venvSite = resolve('.venv/Lib/site-packages');
    const pythonPath = [existsSync(venvSite) ? venvSite : '', env.PYTHONPATH ?? ''].filter(Boolean).join(delimiter);
    return run(customPython, parameters, { ...env, ...(pythonPath ? { PYTHONPATH: pythonPath } : {}) });
  }
  return run('uv', ['run', '--locked', 'python', ...parameters], env);
}

function printBenchmarkSummary(reportPath: string) {
  if (!existsSync(reportPath)) {
    console.error('Benchmark case report was not generated. See the test runner output above.');
    return;
  }
  const { scoring, summary, cases } = reportSchema.parse(readJson(reportPath));
  const notRun = summary.expected - summary.executed;
  console.log(`Benchmark (all selected cases) passed ${summary.passed}/${summary.expected} (${summary.failed} failed, ${summary.errors} evaluation errors, ${notRun} not run).`);
  const redactor = new Redactor(Object.entries(process.env)
    .filter(([key]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key)).map(([, value]) => value ?? ''));
  for (const item of cases) {
    const reason = item.error && redactor.clean(item.error).split(/\r?\n/, 1)[0].trim().slice(0, 500);
    const passedTrials = item.trials.filter(trial => trial.status === 'pass').length;
    const failedScore = item.trials.find(trial => trial.status === 'fail')?.score;
    const details = [`${passedTrials}/${scoring.trialsPerCase} trials passed`];
    if (item.score !== null) details.unshift(`average ${item.score.toFixed(2)}`);
    if (failedScore != null) details.push(`failed trial scored ${failedScore.toFixed(2)}`);
    if (item.trials.length < scoring.trialsPerCase) details.push(`${item.trials.length} run`);
    const detail = `${item.status.toUpperCase()} ${item.caseId} (${details.join(', ')})`;
    if (item.status === 'pass') console.log(detail);
    else console.error(`${detail}${reason ? ' — ' + reason : ''}`);
  }
  return summary;
}

async function publishRun(runDir: string, runId: string) {
  await publishBenchmark(runDir, runId);
  console.log('Langfuse upload receipt: ' + resolve(runDir, 'langfuse.json'));
}

function evaluationEnvironment() {
  // DeepEval treats API_KEY as a Confident AI credential.
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(API_KEY$|LANGFUSE_|CWATCH_AGENT_PROMPT_SNAPSHOT$|CONFIDENT_|DEEPEVAL_)/i.test(key))),
    DEEPEVAL_DISABLE_DOTENV: '1', DEEPEVAL_TELEMETRY_OPT_OUT: 'YES',
    CONFIDENT_METRIC_LOGGING_ENABLED: 'false', PYTHONUTF8: '1',
  };
}

function parseHostOptions(rawArgs: string[]) {
  let localSuite: 'review-tests' | 'analysis-tests' | undefined;
  let caseId = '';
  let skillDir = '';
  let generalSkill = '';
  let trials = '';
  for (let index = 0; index < rawArgs.length; index++) {
    const token = rawArgs[index];
    if (token === '--review-tests' && !localSuite) { localSuite = 'review-tests'; continue; }
    if (token === '--analysis-tests' && !localSuite) { localSuite = 'analysis-tests'; continue; }
    const next = rawArgs[index + 1];
    if (token === '--case' && next && !caseId) { caseId = next; index++; continue; }
    if (token === '--skill-dir' && next && !skillDir) { skillDir = next; index++; continue; }
    if (token === '--general-skill' && next && !generalSkill) { generalSkill = next; index++; continue; }
    if (token === '--trials' && next && !trials) { trials = next; index++; continue; }
    throw Error('Usage: npm run eval:run -- [--review-tests | --analysis-tests] [--case <case-id>] [--skill-dir <path|none>] [--general-skill <path>] [--trials <1-3>]');
  }
  if (caseId && !localSuite) throw Error('--case requires --review-tests or --analysis-tests');
  if (trials) {
    if (!localSuite) throw Error('--trials is only supported with --review-tests or --analysis-tests');
    const parsed = Number(trials);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3) throw Error('--trials must be an integer between 1 and 3');
  }
  if (caseId) {
    const loader = localSuite === 'review-tests' ? loadReviewTestCases : loadAnalysisTestCases;
    if (!loader().some(item => item.id === caseId)) throw Error(`Unknown ${localSuite} case: ${caseId}`);
  }
  if (skillDir && skillDir !== 'none' && !existsSync(resolve(skillDir))) {
    throw Error('Skill override directory not found: ' + skillDir);
  }
  if (generalSkill && !existsSync(resolve(generalSkill))) {
    throw Error('General skill override file not found: ' + generalSkill);
  }
  return { localSuite, caseId, skillDir, generalSkill, trials };
}

async function main() {
  if (['check', 'calibrate'].includes(mode) && args.length === 0) {
    const env = { ...evaluationEnvironment(), BENCHMARK_LIVE_CALIBRATION: mode === 'calibrate' ? '1' : '0' };
    process.exitCode = runPython(['-m', 'pytest', '-p', 'no:deepeval', '-q', 'evals/test_scoring.py'], env);
    return;
  }
  if (mode === 'compare') {
    process.exitCode = runPython(['evals/compare.py', ...args], evaluationEnvironment());
    return;
  }
  if (mode === 'host' && args.length === 1 && args[0] === '--help') {
    console.log([
      'npm run eval:run',
      'Set BENCHMARK_SUITE to smoke (default), regression, or all.',
      'npm run eval:run -- --review-tests [--case <id>] [--skill-dir <path|none>] [--trials <1-3>]',
      'npm run eval:run -- --analysis-tests [--case <id>] [--skill-dir <path|none>] [--trials <1-3>]',
      'npm run eval:compare -- <baseline-report.json> <candidate-report.json> [--out <file.md>] [--json]',
    ].join('\n'));
    return;
  }
  if (mode === 'publish') {
    const id = z.uuid().parse(args[0]);
    if (args.length > 2 || (args.length === 2 && !['--review-tests', '--analysis-tests'].includes(args[1]))) {
      throw Error('Usage: npm run eval:publish -- <run-id> [--review-tests | --analysis-tests]');
    }
    const directory = args[1] === '--review-tests'
      ? 'artifacts/review-tests'
      : args[1] === '--analysis-tests'
        ? 'artifacts/analysis-tests'
        : 'artifacts/benchmark';
    await publishRun(resolve(directory, id), id);
    return;
  }
  if (!['host', 'ci', 'docker'].includes(mode)) throw Error('invalid benchmark command');
  if (mode !== 'host' && args.length) throw Error('invalid benchmark arguments');
  const hostOptions = mode === 'host' ? parseHostOptions(args) : { localSuite: undefined, caseId: '', skillDir: '', generalSkill: '', trials: '' };
  const suite = hostOptions.localSuite ?? z.enum(['all', 'smoke', 'regression']).parse(process.env.BENCHMARK_SUITE || 'smoke');
  const runId = randomUUID();
  const artifactRoot = hostOptions.localSuite ? 'artifacts/' + hostOptions.localSuite : 'artifacts/benchmark';
  const runDir = resolve(artifactRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const git = (arguments_: string[]) => spawnSync('git', arguments_, { encoding: 'utf8' });
  const dirty = git(['status', '--porcelain']);
  const commit = git(['rev-parse', 'HEAD']);
  const env = {
    ...evaluationEnvironment(),
    BENCHMARK_AGENT_API_KEY: process.env.BENCHMARK_AGENT_API_KEY ?? process.env.API_KEY,
    BENCHMARK_RUN_ID: runId,
    BENCHMARK_RUN_DIR: runDir,
    BENCHMARK_COMMIT: commit.status === 0 ? commit.stdout.trim() : process.env.GITHUB_SHA || 'unavailable',
    BENCHMARK_TREE_STATE: dirty.status === 0 ? dirty.stdout.trim() ? 'dirty' : 'clean' : 'unavailable',
    BENCHMARK_SUITE: suite,
    BENCHMARK_CASE_ID: hostOptions.caseId,
    BENCHMARK_REVIEW_CASE_ID: hostOptions.localSuite === 'review-tests' ? hostOptions.caseId : '',
    ...(hostOptions.skillDir ? { BENCHMARK_SKILL_OVERRIDE: hostOptions.skillDir } : {}),
    ...(hostOptions.generalSkill ? { BENCHMARK_GENERAL_SKILL_OVERRIDE: hostOptions.generalSkill } : {}),
    ...(hostOptions.trials ? { BENCHMARK_TRIALS: hostOptions.trials } : {}),
    BENCHMARK_ENV: mode,
    DEEPEVAL_CACHE_FOLDER: resolve(runDir, '.deepeval'),
    PYTEST_ADDOPTS: '--junitxml="' + resolve(runDir, 'junit.xml') + '"',
  };
  console.log('Benchmark report directory: ' + runDir);
  const exit = mode === 'docker'
    ? run('docker', ['compose', '-f', 'compose.eval.yml', 'run', '--build', '--rm', '-T', 'eval'], env)
    : runPython(['-m', 'pytest', '-p', 'no:deepeval', '-q', '--durations=10', 'evals/test_agent.py'], env);
  process.exitCode = exit;
  const summary = printBenchmarkSummary(resolve(runDir, 'report.json'));
  if (mode !== 'ci' && summary && process.env.BENCHMARK_PUBLISH !== '0') {
    try {
      if (readLangfuseConfig()) await publishRun(runDir, runId);
    } catch (error) {
      console.warn('Langfuse upload warning: ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (exit === 0 && (!summary?.complete || summary.passed !== summary.expected)) throw Error('incomplete or failed benchmark gate');
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode ||= 1;
});
