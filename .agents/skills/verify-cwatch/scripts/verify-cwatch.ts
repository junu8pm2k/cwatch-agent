import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { RunService } from '@cwatch/server-core/runtime/run-service';
import { createWebToolDefinitions } from '@cwatch/shared/sources/web-tools';
import { startWebServer } from '../../../../apps/web/src/server.ts';
import { browserExecutable } from '../../../../tests/browser-fixture.ts';
import { fixture } from '../../../../tests/harness.ts';
import { WorkbenchPage } from '../../../../tests/web-ui-page.ts';

const ROOT = process.cwd();
const BASE_DIR = resolve(ROOT, 'artifacts', 'verify-cwatch');

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function makeRunId(args: string[]): string {
  const supplied = getArg(args, '--run-id');
  if (supplied) {
    assert.match(supplied, /^[a-zA-Z0-9_-]+$/, '--run-id must match [a-zA-Z0-9_-]+');
    return supplied;
  }
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function gitHead(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function checkPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function inspectHostLock(): { exists: boolean; active: boolean; pid?: number; origin?: string } {
  const lockPath = resolve(ROOT, '.runtime', 'web', '.host.lock');
  if (!existsSync(lockPath)) return { exists: false, active: false };
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; origin?: string };
    const active = typeof raw.pid === 'number' && checkPidAlive(raw.pid);
    return { exists: true, active, pid: raw.pid, origin: raw.origin };
  } catch {
    return { exists: true, active: false };
  }
}

async function probeOrigin(origin: string): Promise<Record<string, unknown>> {
  const res = await fetch(new URL('/api/bootstrap', origin));
  assert.equal(res.status, 200, `GET /api/bootstrap returned ${res.status}`);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes("default-src 'self'"), 'expected strict CSP header');
  const data = (await res.json()) as {
    csrfToken?: string;
    profiles?: unknown[];
    skills?: unknown[];
    maxConcurrentRuns?: number;
  };
  assert.match(data.csrfToken ?? '', /^[a-f0-9]{64}$/, 'expected 64-hex csrfToken');
  assert.ok(Array.isArray(data.profiles) && data.profiles.length > 0, 'expected non-empty profiles');
  assert.ok(Array.isArray(data.skills), 'expected skills array');
  return {
    origin,
    status: res.status,
    profiles: data.profiles.length,
    skills: data.skills.length,
    maxConcurrentRuns: data.maxConcurrentRuns,
    cspPresent: true,
  };
}

async function runDoctor(origin?: string): Promise<Record<string, unknown>> {
  const [major, minor] = process.versions.node.split('.').map(Number);
  assert.ok(major > 24 || (major === 24 && minor >= 5), `Node >=24.5 required, got ${process.versions.node}`);

  const requiredFiles = [
    'scripts/check-structure.ts',
    'examples/task.json',
    'examples/task-agent.json',
    'examples/sources.json',
    'fixtures/model-script.json',
    'fixtures/model-script-agent.json',
  ];
  for (const rel of requiredFiles) {
    assert.ok(existsSync(resolve(ROOT, rel)), `missing required file: ${rel}`);
  }

  const browserPath = browserExecutable();
  assert.ok(browserPath, 'no Playwright/Edge/Chrome browser executable found');

  const report: Record<string, unknown> = {
    ok: true,
    checkedAt: new Date().toISOString(),
    nodeVersion: process.versions.node,
    gitHead: gitHead(),
    browserExecutable: browserPath,
    defaultWebHostLock: inspectHostLock(),
  };

  if (origin) {
    report.liveProbe = await probeOrigin(origin);
  }
  return report;
}

function webSignalFixture() {
  return {
    configureRegistry: async (
      registry: import('@cwatch/shared/tools/registry').ToolRegistry,
      signal: AbortSignal,
    ) => {
      await registry.register(
        'web',
        'builtin',
        {
          listTools: async () => createWebToolDefinitions(),
          callTool: async () => {
            const data = fixture();
            data.signals.forEach(s => {
              s.sourceSlug = 'web';
            });
            return data;
          },
          close: async () => {},
        },
        signal,
      );
    },
  };
}

async function withIsolatedWorkbench<T>(
  runId: string,
  task: (ctx: {
    origin: string;
    page: Page;
    ui: WorkbenchPage;
    service: RunService;
    tmpDir: string;
    proofDir: string;
    errors: string[];
  }) => Promise<T>,
): Promise<{ result: T; proofDir: string; tmpDir: string }> {
  const tmpDir = resolve(BASE_DIR, `tmp-${runId}`);
  const proofDir = resolve(BASE_DIR, `proof-${runId}`);
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(proofDir, { recursive: true });

  const service = new RunService({ root: ROOT, outputRoot: tmpDir, ...webSignalFixture() });
  const app = await startWebServer({ root: ROOT, port: 0, service });
  const errors: string[] = [];
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;

  try {
    browser = await chromium.launch({
      executablePath: browserExecutable(),
      headless: true,
      ...(process.env.EVAL_BROWSER_NO_SANDBOX === '1' ? { chromiumSandbox: false } : {}),
    });
    context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
    const page = await context.newPage();
    page.on('pageerror', err => errors.push(String(err)));

    const result = await task({
      origin: app.origin,
      page,
      ui: new WorkbenchPage(page, app.origin),
      service,
      tmpDir,
      proofDir,
      errors,
    });
    return { result, proofDir, tmpDir };
  } finally {
    try {
      await context?.close();
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          await app.close();
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    }
  }
}

async function runWebDemo(runId: string): Promise<void> {
  const { result, proofDir, tmpDir } = await withIsolatedWorkbench(runId, async ctx => {
    const doctor = await runDoctor(ctx.origin);

    await ctx.page.goto(ctx.origin);
    await ctx.page.getByText('本地服务已连接', { exact: true }).waitFor();

    // Open demo investigation from the user-facing example card.
    await ctx.page.getByRole('button', { name: /演示完整调查流程/ }).click();
    await ctx.page.locator('#investigation-fields').waitFor({ state: 'visible' });
    await ctx.page.screenshot({ path: resolve(ctx.proofDir, '01-confirm-investigation.png'), fullPage: true });

    // Start run and wait for completion + report tab.
    await ctx.ui.start();
    await ctx.ui.completed();
    await ctx.ui.report();
    await ctx.page.locator('#evidence-rail').waitFor({ state: 'visible' });
    await ctx.page.screenshot({ path: resolve(ctx.proofDir, '02-completed-report.png'), fullPage: true });

    // Capture accessible snapshot of the main workbench.
    const ariaSnapshot = await ctx.page.locator('#main').ariaSnapshot();
    writeFileSync(resolve(ctx.proofDir, '02-completed-report.aria.txt'), ariaSnapshot, 'utf8');

    // Save to "我的调研" and verify second user-facing view after reload.
    await ctx.ui.saveReport();

    // Export all 5 formats from the Export Draft modal.
    await ctx.page.locator('#export-run').click();
    const exportModal = ctx.page.locator('#export-modal');
    await exportModal.waitFor({ state: 'visible' });
    await ctx.page.screenshot({ path: resolve(ctx.proofDir, '03-export-modal.png'), fullPage: true });

    const exportFormats: Record<string, { bytes: number; matched: boolean }> = {};
    for (const [fmt, pattern] of [
      ['md', /调研概要[\s\S]*合成测试快照/],
      ['html', /<!doctype html>[\s\S]*完整调查报告正文/i],
      ['doc', /urn:schemas-microsoft-com:office:word/],
      ['csv', /主张编号,主张内容/],
      ['json', /"schemaVersion": "cwatch\.draft-export\.v1"/],
    ] as const) {
      const downloading = ctx.page.waitForEvent('download');
      await exportModal.locator(`[data-export-format="${fmt}"]`).click();
      const dl = await downloading;
      const filePath = await dl.path();
      assert.ok(filePath, `download missing for ${fmt}`);
      const content = readFileSync(filePath, 'utf8');
      assert.match(content, pattern, `export format ${fmt} content mismatch`);
      exportFormats[fmt] = { bytes: Buffer.byteLength(content, 'utf8'), matched: true };
    }

    await ctx.page.keyboard.press('Escape');
    await exportModal.waitFor({ state: 'hidden' });

    // Verify on-disk side effects before reload.
    const runs = ctx.service.list();
    assert.equal(runs.length, 1, 'expected exactly 1 persisted run in isolated outputRoot');
    const savedRun = runs[0];
    const summaryPath = resolve(ctx.tmpDir, savedRun.id, 'summary.json');
    assert.ok(existsSync(summaryPath), 'expected summary.json on disk');
    const tracePath = savedRun.traceRunId
      ? resolve(ctx.tmpDir, savedRun.id, 'traces', `${savedRun.traceRunId}.json`)
      : undefined;
    assert.ok(tracePath && existsSync(tracePath), 'expected structured trace JSON on disk');
    const traceDoc = JSON.parse(readFileSync(tracePath, 'utf8')) as { integrity?: { valid?: boolean } };
    assert.equal(traceDoc.integrity?.valid, true, 'expected valid structured trace integrity');

    // Reload browser and open saved run via "我的调研" (second-view persistence proof).
    await ctx.page.reload();
    await ctx.page.getByText('本地服务已连接', { exact: true }).waitFor();
    await ctx.ui.openSavedRun(savedRun.id);
    await ctx.ui.completed();
    await ctx.ui.report();
    await ctx.page.screenshot({ path: resolve(ctx.proofDir, '04-reloaded-saved-run.png'), fullPage: true });

    // Mobile overflow sanity check.
    await ctx.page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await ctx.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(mobileOverflow, false, 'expected zero horizontal overflow at 390px viewport');

    assert.deepEqual(ctx.errors, [], `unexpected page errors: ${ctx.errors.join('; ')}`);

    const manifest = {
      feature: 'web-investigation-demo',
      entryPoint: 'button[name=/演示完整调查流程/] -> 开始调查 -> 保存到我的调研 -> 导出草稿 -> reload -> 我的调研',
      provenance: 'fixture-replay (real HTTP/SSE, real RunService, real Playwright browser, deterministic replay model)',
      runId,
      verifiedAt: new Date().toISOString(),
      doctor,
      persistedRunId: savedRun.id,
      traceRunId: savedRun.traceRunId,
      traceIntegrityValid: true,
      claimsCount: savedRun.claims.length,
      exportFormats,
      mobileOverflow,
      pageErrors: ctx.errors,
      artifacts: [
        '01-confirm-investigation.png',
        '02-completed-report.png',
        '02-completed-report.aria.txt',
        '03-export-modal.png',
        '04-reloaded-saved-run.png',
      ],
    };
    writeFileSync(resolve(ctx.proofDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return manifest;
  });

  // Post-cleanup survival verification.
  assert.equal(existsSync(tmpDir), false, 'cleanup failed: tmpDir still exists');
  assert.equal(existsSync(resolve(proofDir, 'manifest.json')), true, 'cleanup ate proof manifest.json');
  console.log(JSON.stringify({ gate: 'PASS', proofDir, tmpCleaned: !existsSync(tmpDir), summary: result }, null, 2));
}

async function runWebConnections(runId: string): Promise<void> {
  const { result, proofDir, tmpDir } = await withIsolatedWorkbench(runId, async ctx => {
    const doctor = await runDoctor(ctx.origin);

    await ctx.page.goto(ctx.origin);
    await ctx.page.getByText('本地服务已连接', { exact: true }).waitFor();

    await ctx.page.getByRole('button', { name: '来源与连接', exact: true }).click();
    const panel = ctx.page.locator('#connections-panel');
    await panel.waitFor({ state: 'visible' });

    // Confirm API reflects real built-in skills and sanitized extension state.
    const extRes = await fetch(new URL('/api/extensions', ctx.origin));
    assert.equal(extRes.status, 200, 'GET /api/extensions failed');
    const extData = (await extRes.json()) as { skills?: Array<{ name: string }> };
    assert.ok(Array.isArray(extData.skills) && extData.skills.length > 0, 'expected built-in skills in /api/extensions');

    await ctx.page.screenshot({ path: resolve(ctx.proofDir, '01-connections-panel.png'), fullPage: true });
    const ariaSnapshot = await panel.ariaSnapshot();
    writeFileSync(resolve(ctx.proofDir, '01-connections-panel.aria.txt'), ariaSnapshot, 'utf8');

    // Open the detail modal for a built-in skill if rendered.
    const firstSkill = extData.skills[0].name;
    const skillRes = await fetch(new URL(`/api/extensions/skills/${firstSkill}`, ctx.origin));
    assert.equal(skillRes.status, 200, `GET /api/extensions/skills/${firstSkill} failed`);
    const skillDetail = (await skillRes.json()) as { name?: string; content?: string };
    assert.equal(skillDetail.name, firstSkill);
    assert.ok((skillDetail.content ?? '').length > 0, 'expected non-empty skill markdown content');

    assert.deepEqual(ctx.errors, [], `unexpected page errors: ${ctx.errors.join('; ')}`);

    const manifest = {
      feature: 'web-connections-extensions',
      entryPoint: 'button[name="来源与连接"] + GET /api/extensions + GET /api/extensions/skills/:name',
      provenance: 'live-local-state-read (real HTTP API and isolated RunService)',
      runId,
      verifiedAt: new Date().toISOString(),
      doctor,
      skillsCount: extData.skills.length,
      inspectedSkill: firstSkill,
      pageErrors: ctx.errors,
      artifacts: ['01-connections-panel.png', '01-connections-panel.aria.txt'],
    };
    writeFileSync(resolve(ctx.proofDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return manifest;
  });

  assert.equal(existsSync(tmpDir), false, 'cleanup failed: tmpDir still exists');
  assert.equal(existsSync(resolve(proofDir, 'manifest.json')), true, 'cleanup ate proof manifest.json');
  console.log(JSON.stringify({ gate: 'PASS', proofDir, tmpCleaned: !existsSync(tmpDir), summary: result }, null, 2));
}

function runCliJson(args: string[]): { command: string; exitCode: number; stdout: string; json: Record<string, unknown> } {
  const fullArgs = ['--experimental-transform-types', 'apps/cli/src/index.ts', ...args];
  const stdout = execFileSync(process.execPath, fullArgs, { cwd: ROOT, encoding: 'utf8' });
  const jsonStart = stdout.indexOf('{');
  assert.ok(jsonStart >= 0, `expected JSON output from CLI, got: ${stdout}`);
  return {
    command: `node ${fullArgs.join(' ')}`,
    exitCode: 0,
    stdout,
    json: JSON.parse(stdout.slice(jsonStart)) as Record<string, unknown>,
  };
}

async function runCliDemo(runId: string): Promise<void> {
  const tmpDir = resolve(BASE_DIR, `tmp-${runId}`);
  const proofDir = resolve(BASE_DIR, `proof-${runId}`);
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(proofDir, { recursive: true });

  try {
    const doctor = await runDoctor();

    // 1. Generic agent replay
    const agentOut = resolve(tmpDir, 'cli-agent');
    const agentRun = runCliJson([
      'run',
      '--mode',
      'replay',
      '--task',
      'examples/task-agent.json',
      '--out',
      agentOut,
    ]);
    assert.equal(agentRun.json.status, 'complete', 'expected generic agent replay status=complete');
    assert.ok(typeof agentRun.json.runId === 'string', 'expected agent runId');
    const agentTrace = runCliJson(['trace', '--out', agentOut, '--run', String(agentRun.json.runId)]);
    assert.equal((agentTrace.json.integrity as { valid?: boolean })?.valid, true, 'expected valid agent trace integrity');

    // 2. Investigation replay + inspect + replay + trace + recover
    const invOut = resolve(tmpDir, 'cli-investigation');
    const invRun = runCliJson([
      'run',
      '--mode',
      'replay',
      '--task',
      'examples/task.json',
      '--sources',
      'examples/sources.json',
      '--out',
      invOut,
    ]);
    assert.equal(invRun.json.status, 'complete', 'expected investigation replay status=complete');
    const invRunId = String(invRun.json.runId);
    assert.ok(typeof invRun.json.report === 'string' && existsSync(invRun.json.report), 'expected saved investigation report');

    const inspected = runCliJson(['inspect', '--out', invOut]);
    assert.ok(Array.isArray(inspected.json.executions), 'expected executions array from inspect');

    const traced = runCliJson(['trace', '--out', invOut, '--run', invRunId]);
    assert.equal((traced.json.integrity as { valid?: boolean })?.valid, true, 'expected valid investigation trace integrity');

    const replayed = runCliJson(['replay', '--out', invOut, '--run', invRunId]);
    assert.ok(replayed.json, 'expected replayed state object');

    const recovered = runCliJson(['recover', '--out', invOut]);
    assert.equal(recovered.json.policy, 'unknown; no automatic tool replay');

    writeFileSync(resolve(proofDir, 'cli-agent-trace.json'), JSON.stringify(agentTrace.json, null, 2), 'utf8');
    writeFileSync(resolve(proofDir, 'cli-investigation-trace.json'), JSON.stringify(traced.json, null, 2), 'utf8');
    writeFileSync(resolve(proofDir, 'cli-investigation-inspect.json'), JSON.stringify(inspected.json, null, 2), 'utf8');

    const manifest = {
      feature: 'cli-generic-agent + cli-investigation-lifecycle',
      provenance: 'fixture-replay (real CLI, real ToolExecutor/Permission/Trace/FileStore, deterministic ReplayModel)',
      runId,
      verifiedAt: new Date().toISOString(),
      doctor,
      agent: { command: agentRun.command, runId: agentRun.json.runId, status: agentRun.json.status, traceValid: true },
      investigation: {
        command: invRun.command,
        runId: invRunId,
        status: invRun.json.status,
        executionsCount: (inspected.json.executions as unknown[]).length,
        traceValid: true,
        recoverPolicy: recovered.json.policy,
      },
      artifacts: ['cli-agent-trace.json', 'cli-investigation-trace.json', 'cli-investigation-inspect.json'],
    };
    writeFileSync(resolve(proofDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // Clean tmpDir before post-cleanup assertion.
    rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(existsSync(tmpDir), false, 'cleanup failed: tmpDir still exists');
    assert.equal(existsSync(resolve(proofDir, 'manifest.json')), true, 'cleanup ate proof manifest.json');
    console.log(JSON.stringify({ gate: 'PASS', proofDir, tmpCleaned: !existsSync(tmpDir), summary: manifest }, null, 2));
  } finally {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const [subcommand, ...args] = process.argv.slice(2);
  if (!subcommand || subcommand === 'help' || subcommand === '--help') {
    console.log(
      'Usage: node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts <doctor|web-demo|web-connections|cli-demo> [--run-id ID] [--origin URL]',
    );
    return;
  }

  if (subcommand === 'doctor') {
    const result = await runDoctor(getArg(args, '--origin'));
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const runId = makeRunId(args);
  if (subcommand === 'web-demo') {
    await runWebDemo(runId);
    return;
  }
  if (subcommand === 'web-connections') {
    await runWebConnections(runId);
    return;
  }
  if (subcommand === 'cli-demo') {
    await runCliDemo(runId);
    return;
  }
  throw new Error(`unknown subcommand: ${subcommand}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
