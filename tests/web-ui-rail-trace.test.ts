import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { id, type CompetitorTask } from '@cwatch/core/types';
import type { RunSnapshot } from '@cwatch/core/types/runs';
import { RunService, type RunServiceOptions } from '@cwatch/server-core/runtime/run-service';
import { FileStore } from '@cwatch/shared/sessions/storage';
import { Trace } from '@cwatch/shared/sessions/trace';
import { createWebToolDefinitions } from '@cwatch/shared/sources/web-tools';
import { startWebServer } from '../apps/web/src/server.ts';
import { browserExecutable } from './browser-fixture.ts';
import { check, fixture, store, task as makeTask, type EvalCase } from './harness.ts';
import { WorkbenchPage } from './web-ui-page.ts';

const localCases: EvalCase[] = [];
function registerCase(group: EvalCase['group'], name: string, run: EvalCase['run']): void {
  localCases.push({ group, name, run, critical: true });
  check(group, name, run);
}

const VALID_SHA256 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const CORRUPT_SHA256 = 'deadbeef00112233445566778899aabbccddeeff00112233445566778899aabb';

function seedRichRun(outputRoot: string): { runId: string; traceRunId: string; snapshot: RunSnapshot } {
  const runId = id();
  const traceRunId = id();
  const task: CompetitorTask = {
    ...makeTask(),
    taskId: 'rail-trace-upgrade-01',
    competitor: { id: 'acme', name: 'Acme AI', aliases: ['Acme'], domains: ['acme.example'] },
    product: 'Acme Code Plan',
    allowedSources: ['web'],
  };

  const runStore = new FileStore(resolve(outputRoot, runId));
  const createdAt = '2026-04-10T08:00:00.000Z';
  const endedAt = '2026-04-10T08:00:18.000Z';

  const snapshot: RunSnapshot = {
    id: runId,
    task,
    profile: 'web',
    mode: 'live',
    permission: 'explore',
    status: 'complete',
    createdAt,
    updatedAt: endedAt,
    endedAt,
    traceRunId,
    langfuse: {
      status: 'exported',
      traceId: '0123456789abcdef0123456789abcdef',
      traceUrl: 'https://cloud.langfuse.com/project/proj-fixture/traces/0123456789abcdef0123456789abcdef',
    },
    activities: [
      { sequence: 1, timestamp: '2026-04-10T08:00:01.000Z', kind: 'plan', stage: 0, message: '调查计划已保存并提交。' },
      { sequence: 2, timestamp: '2026-04-10T08:00:02.000Z', kind: 'tool', stage: 1, tool: 'web_search', message: '准备调用 web_search', detail: '{"query":"Acme Code Plan pricing 2026"}', callId: 'call-1', batchId: 'batch-1', batchSize: 3 },
      { sequence: 3, timestamp: '2026-04-10T08:00:02.005Z', kind: 'tool', stage: 1, tool: 'web_fetch', message: '准备调用 web_fetch', detail: '{"url":"https://docs.acme.example/pricing/code-plan-2026"}', callId: 'call-2', batchId: 'batch-1', batchSize: 3 },
      { sequence: 4, timestamp: '2026-04-10T08:00:02.010Z', kind: 'tool', stage: 1, tool: 'web_fetch', message: '准备调用 web_fetch', detail: '{"url":"https://timeout.acme.example/old"}', callId: 'call-3', batchId: 'batch-1', batchSize: 3 },
      { sequence: 5, timestamp: '2026-04-10T08:00:04.000Z', kind: 'tool', stage: 1, tool: 'web_search', state: 'completed', message: 'web_search 已完成', callId: 'call-1' },
      { sequence: 6, timestamp: '2026-04-10T08:00:05.000Z', kind: 'tool', stage: 1, tool: 'web_fetch', state: 'completed', message: 'web_fetch 已完成', callId: 'call-2' },
      { sequence: 7, timestamp: '2026-04-10T08:00:06.000Z', kind: 'error', stage: 1, tool: 'web_fetch', state: 'failed', message: 'web_fetch 未完成', detail: 'timeout: upstream fetch timed out', callId: 'call-3' },
      { sequence: 8, timestamp: '2026-04-10T08:00:07.000Z', kind: 'analysis', stage: 1, tool: 'workflow__assess_search', message: '准备调用 workflow__assess_search', detail: '{"query":"Acme Code Plan pricing 2026"}' },
      { sequence: 9, timestamp: '2026-04-10T08:00:07.200Z', kind: 'error', stage: 1, tool: 'workflow__assess_search', state: 'failed', message: 'workflow__assess_search 未完成', detail: 'Error: search_candidate_not_observed' },
      { sequence: 10, timestamp: '2026-04-10T08:00:08.000Z', kind: 'tool', stage: 1, tool: 'web_search', message: '准备调用 web_search', detail: '{"query":"extra query"}', callId: 'call-4' },
      { sequence: 11, timestamp: '2026-04-10T08:00:08.050Z', kind: 'tool', stage: 1, tool: 'web_search', state: 'skipped', message: 'web_search 已跳过（工具额度受限）', callId: 'call-4' },
      { sequence: 12, timestamp: '2026-04-10T08:00:17.000Z', kind: 'system', stage: 4, message: '调查已完成，报告已保存。' },
    ],
    approvals: [],
    gaps: ['pricing_enterprise_tier: 未公开企业版年度折扣细则'],
    claims: [
      {
        id: 'claim-1',
        text: 'Acme Code Plan Pro 月费调整为 29 美元，并新增 2x 速率配额。',
        evidence: [
          {
            source: 'web',
            url: 'https://docs.acme.example/pricing/code-plan-2026',
            title: 'Acme Code Plan 2026 Pricing Announcement',
            publishedAt: '2026-04-08T10:00:00.000Z',
            provenance: 'live',
            retrievedAt: '2026-04-10T08:00:05.000Z',
            excerpt: 'Starting April 8, 2026, Acme Code Plan Pro is priced at $29/month with doubled rate limits and priority queue access for all subscribers across supported regions.',
            domain: 'docs.acme.example',
            snapshotHash: VALID_SHA256,
            snapshotVerified: true,
            attribution: 'matched',
            timeStatus: 'in_window',
          },
          {
            source: 'web',
            url: 'https://releases.acme.example/changelog/v2-4',
            title: 'Release Notes v2.4 (Corrupt Snapshot Fixture)',
            publishedAt: null,
            provenance: 'fixture',
            snapshotHash: CORRUPT_SHA256,
            snapshotVerified: false,
            attribution: 'ambiguous',
            timeStatus: 'out_of_window',
          },
        ],
      },
      {
        id: 'claim-2',
        text: '旧格式兼容与安全转义校验主张。',
        evidence: [
          {
            source: 'official',
            url: 'https://legacy.acme.example/notes/legacy-1',
            title: 'Legacy Minimal Evidence Card',
            publishedAt: '2026-04-02T00:00:00.000Z',
            provenance: 'fixture',
          },
          {
            source: '<b>xss-src</b>',
            url: 'javascript:alert(1)',
            title: '<img src=x onerror="window.__railXss=1">不安全标题',
            publishedAt: '2026-04-03T00:00:00.000Z',
            provenance: 'live',
            retrievedAt: '2026-04-10T08:00:09.000Z',
            excerpt: '<img src=x onerror="window.__railXss=2">摘录防注入内容',
            domain: '<svg onload="window.__railXss=3">evil.test',
            snapshotHash: '<img src=x onerror="window.__railXss=4">ff00aa11',
            snapshotVerified: true,
            attribution: 'wrong_entity',
            timeStatus: 'unknown_time',
          },
        ],
      },
    ],
    toolCalls: 7,
    modelTurns: 3,
    totalTokens: 1580,
    reportReady: true,
    stage: 5,
    revision: 4,
  };

  runStore.text('reports/' + traceRunId + '.md', [
    '# Acme AI / Acme Code Plan 调查草稿',
    '',
    '本报告用于验证右侧引用证据栏与左侧结构化 Trace 抽屉升级。',
  ].join('\n'));
  runStore.write('summary.json', { view: { ...snapshot, activities: [], approvals: [] }, reportPath: 'reports/' + traceRunId + '.md' });
  for (const act of snapshot.activities) runStore.append('activity.jsonl', act);

  // Build real Trace events so RunService.trace() projects and Zod-validates a real StructuredTrace
  const trace = new Trace(runStore, task.taskId, traceRunId);
  const emitToolStep = (
    toolName: string,
    input: Record<string, unknown>,
    result: unknown,
    sdkToolCallId?: string,
  ): void => {
    const requestId = id();
    const bindingId = 'bind-' + toolName;
    const base = {
      requestId,
      taskId: task.taskId,
      toolName,
      bindingId,
      argsHash: VALID_SHA256,
      ...(sdkToolCallId ? { sdkToolCallId } : {}),
    };
    trace.emit('pre_tool_use_request', { ...base, input });
    trace.emit('policy_decision', {
      requestId,
      binding: { id: bindingId, proxy_name: toolName },
      argsHash: VALID_SHA256,
      effectiveMode: 'explore',
      decision: 'ALLOW',
      reason: 'test_fixture_allow',
    });
    trace.emit('pre_tool_use_response', {
      ...base,
      action: 'allow',
      reason: 'test_fixture_allow',
      effectiveMode: 'explore',
    });
    trace.emit('execution_started', {
      requestId,
      bindingId,
      ...(sdkToolCallId ? { sdkToolCallId } : {}),
    });
    trace.emit('execution_finished', {
      requestId,
      state: 'completed',
      result,
    });
    trace.emit('observation_added', {
      name: toolName,
      observation: result,
      ...(sdkToolCallId ? { sdkToolCallId } : {}),
    });
  };

  trace.emit('run_started', {
    task,
    mode: 'live',
    permissionMode: 'explore',
    engine: 'pi',
    model: { provider: 'fixture-provider', id: 'fixture-model-1' },
  });

  // Model turn 1 -> call workflow__save_plan
  const planInput = {
    taskId: task.taskId,
    objective: '核验 Acme Code Plan 2026 年 4 月最新定价与功能配额变化',
    sources: ['web'],
    queries: ['site:acme.example Acme Code Plan pricing 2026', 'Acme Code Plan v2.4 changelog'],
    evidenceRequirements: ['公开 HTTPS 来源链接与 SHA-256 快照', '明确发布时间与实体归属核验'],
    window: { start: task.window.start, end: task.window.end },
  };
  trace.emit('model_requested', { iteration: 1, contextChars: 3420 });
  trace.emit('decision_made', {
    iteration: 1,
    decision: { kind: 'call_tool', name: 'workflow__save_plan', args: planInput },
  });
  trace.emit('model_usage', { iteration: 1, purpose: 'turn', usage: { input: 300, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 420 } });
  emitToolStep('workflow__save_plan', planInput, { submitted: true, path: 'plans/' + traceRunId + '.json', sources: ['web'] });

  // Model turn 2 -> parallel call web_search + web_fetch
  const searchInput = { query: 'Acme Code Plan pricing 2026', limit: 5 };
  const fetchInput = { url: 'https://docs.acme.example/pricing/code-plan-2026' };
  trace.emit('model_requested', { iteration: 2, contextChars: 5120 });
  trace.emit('decision_made', {
    iteration: 2,
    decision: {
      kind: 'call_tools',
      calls: [
        { sdkToolCallId: 'sdk-1', name: 'web_search', args: searchInput },
        { sdkToolCallId: 'sdk-2', name: 'web_fetch', args: fetchInput },
      ],
    },
  });
  trace.emit('model_usage', { iteration: 2, purpose: 'turn', usage: { input: 500, output: 240, cacheRead: 0, cacheWrite: 0, totalTokens: 740 } });

  emitToolStep(
    'web_search',
    searchInput,
    {
      status: 'success_with_data',
      provenance: 'live',
      signals: [],
      raw: 'search-raw',
      searchResults: [
        {
          url: 'https://docs.acme.example/pricing/code-plan-2026',
          title: 'Acme Code Plan 2026 Official Pricing',
          snippet: 'Pro plan is $29/month with 2x rate limits.',
          published_at: '2026-04-08T10:00:00.000Z',
          retrieved_at: '2026-04-10T08:00:05.000Z',
        },
        {
          url: 'javascript:alert(1)',
          title: '<img src=x onerror="window.__traceXss=1">恶意搜索结果',
          snippet: '<script>window.__traceXss=2</script>拦截测试',
          published_at: null,
          retrieved_at: '2026-04-10T08:00:05.000Z',
        },
      ],
    },
    'sdk-1',
  );

  emitToolStep(
    'web_fetch',
    fetchInput,
    {
      status: 'success_with_data',
      provenance: 'live',
      signals: [],
      raw: 'page-raw',
      http: { status: 200 },
      pages: [
        {
          url: 'https://docs.acme.example/pricing/code-plan-2026',
          title: 'Acme Code Plan 2026 Pricing Page',
          text: 'Acme Code Plan Pro costs $29/month. '.repeat(80),
          published_at: '2026-04-08T10:00:00.000Z',
          retrieved_at: '2026-04-10T08:00:06.000Z',
          truncated: true,
        },
      ],
    },
    'sdk-2',
  );

  emitToolStep(
    'workflow__extract_signal',
    {
      signalType: 'price',
      eventKey: 'acme-code-plan-pro-2026',
      title: 'Acme Code Plan Pro 定价',
      value: '$29/月，速率配额翻倍',
      quote: 'Starting April 8, 2026, Acme Code Plan Pro is priced at $29/month with doubled rate limits.',
      url: 'https://docs.acme.example/pricing/code-plan-2026',
      polarity: 'supports',
    },
    { accepted: true, evidenceId: 'ev-acme-01' },
  );

  emitToolStep(
    'workflow__analyze',
    {},
    {
      claims: [{ id: 'claim-1', text: 'Acme Code Plan Pro 定价: $29/月' }],
      comparisons: [{ eventId: 'event-1', status: 'updated', previousVersions: ['ver-old'], currentVersions: ['ver-new'] }],
      evidenceIds: ['ev-acme-01', 'ev-acme-02'],
      gaps: ['pricing_enterprise_tier: 未公开企业版年度折扣细则'],
    },
  );

  emitToolStep(
    'workflow__review',
    {},
    {
      decision: 'needs_evidence',
      reworkAvailable: true,
      issues: ['snapshot_missing_or_corrupt:ev-acme-02', 'missing_enterprise_pricing_source'],
      evidenceRefs: ['ev-acme-01', 'ev-acme-02'],
    },
  );

  emitToolStep(
    'workflow__draft',
    { narrative: '调查草稿正文。', claimIds: ['claim-1', 'claim-2'] },
    {
      path: 'reports/' + traceRunId + '.md',
      claimIds: ['claim-1', 'claim-2'],
      review: 'accept',
      gaps: ['pricing_enterprise_tier: 未公开企业版年度折扣细则'],
    },
  );

  // Model turn 3 -> respond
  trace.emit('model_requested', { iteration: 3, contextChars: 6890 });
  trace.emit('decision_made', {
    iteration: 3,
    decision: { kind: 'respond', text: '已完成 Acme Code Plan 定价调查，已保存结构化草稿与核验证据。' },
  });
  trace.emit('model_usage', { iteration: 3, purpose: 'turn', usage: { input: 310, output: 110, cacheRead: 0, cacheWrite: 0, totalTokens: 420 } });

  trace.emit('run_completed', { status: 'complete', report: 'reports/' + traceRunId + '.md', gaps: snapshot.gaps });
  return { runId, traceRunId, snapshot };
}

async function createHarness(name: string, options: Partial<RunServiceOptions> = {}, seed = false) {
  const data = store();
  const seeded = seed ? seedRichRun(data.root) : undefined;
  const root = options.root ?? process.cwd();
  const service = new RunService({ root, outputRoot: data.root, ...options });
  const app = await startWebServer({ root, port: 0, service });
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  mkdirSync('artifacts/web-eval', { recursive: true });
  try {
    browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
    context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
    page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(String(error)));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
  } catch (error) {
    await browser?.close();
    await app.close();
    throw error;
  }
  return {
    app,
    service,
    page,
    ui: new WorkbenchPage(page, app.origin),
    seeded,
    pageErrors,
    consoleErrors,
    close: async () => {
      try {
        await browser!.close();
      } finally {
        await app.close();
      }
    },
  };
}

registerCase('integration', 'Evidence Rail renders enriched fields, toggles snapshot metadata without claim highlight misfire, degrades legacy data cleanly and blocks XSS', async () => {
  const h = await createHarness('rail-enriched', {}, true);
  try {
    await h.page.goto(h.app.origin);
    await h.ui.openSavedRun(h.seeded!.runId);
    await h.page.getByText('本地服务已连接', { exact: true }).waitFor();
    await h.page.locator('#evidence-rail .evidence-card').first().waitFor({ state: 'visible' });

    const cards = h.page.locator('#evidence-rail .evidence-card');
    assert.equal(await cards.count(), 4);

    // Card 1: live enriched evidence with domain, excerpt, dual timestamps & verified SHA-256
    const card1 = cards.nth(0);
    const card1Text = await card1.innerText();
    assert.ok(card1Text.includes('docs.acme.example'), 'Card 1 should show domain');
    assert.ok(card1Text.includes('实采来源'), 'Card 1 should show live provenance label');
    assert.ok(card1Text.includes('SHA-256 已核验'), 'Card 1 should show verified SHA-256 badge');
    assert.ok(card1Text.includes(VALID_SHA256.slice(0, 8)), 'Card 1 should show 8-char short hash');
    assert.ok(card1Text.includes('发布:'), 'Card 1 should show published timestamp');
    assert.ok(card1Text.includes('采集:'), 'Card 1 should show retrieved timestamp');
    assert.equal(await card1.locator('.evidence-excerpt').isVisible(), true);
    assert.ok((await card1.locator('.evidence-excerpt').innerText()).includes('$29/month'));

    // Card 2: fixture with fallback hostname extraction, null publishedAt & failed snapshot verification
    const card2 = cards.nth(1);
    const card2Text = await card2.innerText();
    assert.ok(card2Text.includes('releases.acme.example'), 'Card 2 should parse hostname from URL');
    assert.ok(card2Text.includes('合成快照'), 'Card 2 should show fixture provenance label');
    assert.ok(card2Text.includes('快照异常'), 'Card 2 should show alert badge when snapshotVerified === false');
    assert.ok(card2Text.includes('发布: 未知'), 'Card 2 should show unknown published date cleanly');
    assert.equal(await card2.locator('.evidence-snapshot-badge.tone-error').count(), 1);

    // Card 3: legacy minimal evidence degrades cleanly with zero "undefined"
    const card3 = cards.nth(2);
    const card3Text = await card3.innerText();
    assert.ok(card3Text.includes('legacy.acme.example'));
    assert.ok(card3Text.includes('合成快照'));
    assert.ok(card3Text.includes('发布:'));
    assert.equal(card3Text.includes('采集:'), false);
    assert.equal(card3Text.includes('SHA-256'), false);
    assert.equal(card3Text.includes('undefined'), false);
    await card3.locator('.evidence-detail-toggle').click();
    assert.equal(await card3.locator('.evidence-detail-panel').isVisible(), true);
    assert.equal((await card3.locator('.evidence-detail-panel').innerText()).includes('undefined'), false);
    await card3.locator('.evidence-detail-toggle').click();
    assert.equal(await card3.locator('.evidence-detail-panel').isVisible(), false);

    // Expanding/collapsing Card 1 metadata drawer MUST NOT trigger claim highlight
    assert.equal(await h.page.locator('#evidence-rail .evidence-card.highlighted').count(), 0);
    assert.equal(await h.page.locator('#report-content .claim.highlighted').count(), 0);

    const toggle1 = card1.locator('.evidence-detail-toggle');
    assert.equal(await toggle1.getAttribute('aria-expanded'), 'false');
    await toggle1.click();
    assert.equal(await toggle1.getAttribute('aria-expanded'), 'true');
    const panel1 = card1.locator('.evidence-detail-panel');
    await panel1.waitFor({ state: 'visible' });
    const panel1Text = await panel1.innerText();
    assert.ok(panel1Text.includes(VALID_SHA256), 'Expanded panel should display full 64-char SHA-256');
    assert.ok(panel1Text.includes('matched'), 'Expanded panel should display attribution');
    assert.ok(panel1Text.includes('in_window'), 'Expanded panel should display timeStatus');
    assert.ok(panel1Text.includes('priority queue access'), 'Expanded panel should display full excerpt');
    assert.equal(await panel1.locator('a.evidence-origin-link').getAttribute('href'), 'https://docs.acme.example/pricing/code-plan-2026');

    // Verify no claim highlight occurred after clicking toggle button or clicking hash text inside panel
    assert.equal(await h.page.locator('#evidence-rail .evidence-card.highlighted').count(), 0);
    assert.equal(await h.page.locator('#report-content .claim.highlighted').count(), 0);
    await panel1.locator('.evidence-hash-full').click();
    assert.equal(await h.page.locator('#evidence-rail .evidence-card.highlighted').count(), 0);

    // Clicking the card header itself SHOULD trigger bidirectional claim highlight while keeping expanded panel open
    await card1.locator('.evidence-card-top').click();
    assert.equal(await h.page.locator('#evidence-rail .evidence-card.highlighted').count(), 2);
    assert.equal(await h.page.locator('#report-content .claim[data-claim-id="claim-1"].highlighted').count(), 1);
    assert.equal(await card1.locator('.evidence-detail-panel').isVisible(), true);

    // Collapsing works cleanly and does not clear claim highlight
    await toggle1.click();
    assert.equal(await card1.locator('.evidence-detail-panel').isVisible(), false);
    assert.equal(await h.page.locator('#evidence-rail .evidence-card.highlighted').count(), 2);

    // Card 4: XSS payloads are escaped and javascript: URL is blocked
    const card4 = cards.nth(3);
    await card4.locator('.evidence-detail-toggle').click();
    assert.equal(await h.page.locator('#evidence-rail img[src=x]').count(), 0);
    assert.equal(await h.page.locator('#evidence-rail a[href^="javascript:"]').count(), 0);
    assert.equal(await h.page.evaluate(() => Reflect.get(window, '__railXss')), undefined);
    assert.ok((await card4.innerText()).includes('<img src=x'));

    assert.deepEqual(h.pageErrors, []);
    assert.deepEqual(h.consoleErrors, []);
  } finally {
    await h.close();
  }
});

registerCase('integration', 'Workbench retires custom trace drawer and renders safe external Langfuse Trace links', async () => {
  const h = await createHarness('langfuse-link', {}, true);
  try {
    await h.page.goto(h.app.origin);
    await h.ui.openSavedRun(h.seeded!.runId);
    await h.page.getByText('本地服务已连接', { exact: true }).waitFor();

    // Custom trace drawer and toggle button are retired from the workbench DOM
    assert.equal(await h.page.locator('#trace-drawer').count(), 0);
    assert.equal(await h.page.locator('#toggle-trace-drawer').count(), 0);

    // Header Langfuse Trace direct link is visible with safe external link attributes
    const lfLink = h.ui.langfuseLink();
    await lfLink.waitFor({ state: 'visible' });
    assert.equal(
      await lfLink.getAttribute('href'),
      'https://cloud.langfuse.com/project/proj-fixture/traces/0123456789abcdef0123456789abcdef',
    );
    assert.equal(await lfLink.getAttribute('target'), '_blank');
    assert.equal(await lfLink.getAttribute('rel'), 'noopener noreferrer');
    assert.match((await lfLink.innerText()).trim(), /Langfuse Trace/);

    // Collect stage shows exact tool counts (including workflow errors & skipped) and renders parallel batch as a file tree
    await h.page.locator('#pipeline [data-pipeline-stage="1"]').click();
    const collectDetail = h.page.locator('#pipeline-detail');
    const collectText = await collectDetail.innerText();
    assert.ok(collectText.includes('5 次'), 'Collect tool total should count all 5 stage-1 tools');
    assert.ok(collectText.includes('2 / 2（1 跳过）'), 'Collect success/failure/skipped counts must match stage-1 tool outcomes');
    const collectBatch = collectDetail.locator('.step-batch[data-batch-id="batch-1"]');
    await collectBatch.waitFor({ state: 'visible' });
    assert.equal(await collectBatch.getByText(/调用 3 项工具/).count(), 1);
    assert.doesNotMatch(await collectBatch.locator('.step-batch-head').innerText(), /并行/);
    assert.equal(await collectBatch.locator('.step-tree-item').count(), 3);

    // Process tab also renders parallel tool batches as file trees with expandable error detail
    await h.page.getByRole('tab', { name: /执行轨迹/ }).click();
    const processBatch = h.page.locator('#process-content .step-batch[data-batch-id="batch-1"]');
    await processBatch.waitFor({ state: 'visible' });
    assert.equal(await processBatch.locator('.step-tree-item').count(), 3);
    const processBatchHeading = await processBatch.locator('.step-batch-head').innerText();
    assert.match(processBatchHeading, /2 成功 · 1 异常/);
    assert.doesNotMatch(processBatchHeading, /并行/);
    await processBatch.locator('.step-tree-item.state-failed summary').click();
    assert.ok((await processBatch.locator('.step-tree-item.state-failed .error-pre').innerText()).includes('timeout: upstream fetch timed out'));

    // Draft pipeline stage action also links directly to Langfuse
    await h.page.locator('#pipeline [data-pipeline-stage="4"]').click();
    const draftLfLink = h.page.locator('#pipeline-detail a[href^="https://cloud.langfuse.com/"]');
    await draftLfLink.waitFor({ state: 'visible' });
    assert.equal(await draftLfLink.getAttribute('target'), '_blank');
    assert.equal(await draftLfLink.getAttribute('rel'), 'noopener noreferrer');

    assert.deepEqual(h.pageErrors, []);
    assert.deepEqual(h.consoleErrors, []);
  } finally {
    await h.close();
  }
});

registerCase('integration', 'Evidence Rail and Langfuse header maintain theme parity and zero horizontal overflow on 390px mobile plus clean real-replay degradation', async () => {
  const h = await createHarness('theme-mobile', {}, true);
  try {
    await h.page.goto(h.app.origin);
    await h.ui.openSavedRun(h.seeded!.runId);
    await h.page.getByText('本地服务已连接', { exact: true }).waitFor();
    await h.page.locator('#evidence-rail .evidence-card').first().waitFor({ state: 'visible' });

    // Expand full metadata drawer containing 64-char SHA-256 and long URL, plus stage-1 parallel file tree
    await h.page.locator('#pipeline [data-pipeline-stage="1"]').click();
    await h.page.locator('#pipeline-detail .step-batch').first().waitFor({ state: 'visible' });
    await h.page.locator('#evidence-rail .evidence-card').first().locator('.evidence-detail-toggle').click();
    await h.page.locator('#evidence-rail .evidence-detail-panel').first().waitFor({ state: 'visible' });

    // Switch to dark theme and verify
    await h.page.locator('#theme-toggle').click();
    assert.equal(await h.page.evaluate(() => document.documentElement.dataset.theme), 'dark');

    // Mobile 390px check (dark theme + expanded evidence card)
    await h.page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await h.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'No horizontal overflow on 390px with expanded evidence rail in dark theme');

    // Switch back to light theme and check 390px again
    await h.page.setViewportSize({ width: 1440, height: 1080 });
    await h.page.locator('#theme-toggle').click();
    assert.equal(await h.page.evaluate(() => document.documentElement.dataset.theme), 'light');
    await h.page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await h.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'No horizontal overflow on 390px in light theme');

    assert.deepEqual(h.pageErrors, []);
    assert.deepEqual(h.consoleErrors, []);
  } finally {
    await h.close();
  }

  // Real replay run without seeded JSON to verify real RunService end-to-end compatibility
  const hReal = await createHarness('real-replay-compat', {
    configureRegistry: async (registry, signal) => {
      await registry.register('web', 'builtin', {
        listTools: async () => createWebToolDefinitions(),
        callTool: async () => {
          const data = fixture();
          data.signals.forEach(s => { s.sourceSlug = 'web'; });
          return data;
        },
        close: async () => {},
      }, signal);
    },
  }, false);
  try {
    await hReal.ui.open('web');
    await hReal.ui.start();
    await hReal.ui.completed();
    await hReal.ui.report();
    const card = hReal.page.locator('#evidence-rail .evidence-card').first();
    await card.waitFor({ state: 'visible' });
    assert.equal((await card.innerText()).includes('undefined'), false);
    assert.equal(await hReal.ui.langfuseLink().isVisible(), false, 'Replay run must not show external Langfuse link');
    assert.deepEqual(hReal.pageErrors, []);
    assert.deepEqual(hReal.consoleErrors, []);
  } finally {
    await hReal.close();
  }
});

registerCase('integration', 'Evidence Rail appears beside generic agent web answers and claim-less investigations, while staying hidden for local-only tasks', async () => {
  const data = store();
  const root = process.cwd();

  const seedAgentWebRun = (): string => {
    const runId = id();
    const traceRunId = id();
    const runStore = new FileStore(resolve(data.root, runId));
    const snapshot: RunSnapshot = {
      id: runId,
      task: { kind: 'agent', taskId: 'agent-pricing-rail', instruction: 'deepseek API 价格', allowedSources: ['web'] },
      profile: 'agent',
      mode: 'live',
      permission: 'explore',
      status: 'complete',
      createdAt: '2026-12-04T11:34:35.363Z',
      updatedAt: '2026-12-04T11:35:23.089Z',
      endedAt: '2026-12-04T11:35:23.088Z',
      traceRunId,
      activities: [],
      approvals: [],
      gaps: [],
      claims: [],
      evidence: [
        {
          source: 'web',
          url: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/',
          title: 'DeepSeek 官方 API 文档：模型 & 价格',
          publishedAt: null,
          provenance: 'live',
          retrievedAt: '2026-12-04T11:35:15.322Z',
          excerpt: '模型价格单位均为人民币元 / 百万 tokens，包含空闲与高峰时段计费。',
          domain: 'api-docs.deepseek.com',
          snapshotHash: VALID_SHA256,
          snapshotVerified: true,
        },
      ],
      toolCalls: 2,
      modelTurns: 3,
      totalTokens: 18359,
      reportReady: true,
      stage: 5,
      revision: 12,
    };
    runStore.text('responses/' + traceRunId + '.md', '## DeepSeek API 价格\n\n来源：[DeepSeek 官方 API 文档：模型 & 价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)');
    runStore.write('summary.json', { view: snapshot, reportPath: 'responses/' + traceRunId + '.md' });
    return runId;
  };

  const seedLocalAgentRun = (): string => {
    const runId = id();
    const traceRunId = id();
    const runStore = new FileStore(resolve(data.root, runId));
    const snapshot: RunSnapshot = {
      id: runId,
      task: { kind: 'agent', taskId: 'agent-local-only', instruction: '读取 README.md', allowedSources: [] },
      profile: 'agent',
      mode: 'live',
      permission: 'explore',
      status: 'complete',
      createdAt: '2026-12-04T11:30:00.000Z',
      updatedAt: '2026-12-04T11:30:05.000Z',
      endedAt: '2026-12-04T11:30:05.000Z',
      traceRunId,
      activities: [],
      approvals: [],
      gaps: [],
      claims: [],
      toolCalls: 1,
      modelTurns: 2,
      totalTokens: 1200,
      reportReady: true,
      stage: 5,
      revision: 4,
    };
    runStore.text('responses/' + traceRunId + '.md', '已读取 README.md。');
    runStore.write('summary.json', { view: snapshot, reportPath: 'responses/' + traceRunId + '.md' });
    return runId;
  };

  const seedClaimlessInvestigationRun = (): string => {
    const runId = id();
    const traceRunId = id();
    const runStore = new FileStore(resolve(data.root, runId));
    const snapshot: RunSnapshot = {
      id: runId,
      task: {
        ...makeTask(),
        taskId: 'inv-claimless-evidence',
        competitor: { id: 'kimi', name: 'Kimi', aliases: [], domains: ['*'] },
        product: 'Coding Plan',
        allowedSources: ['web'],
      },
      profile: 'web',
      mode: 'live',
      permission: 'explore',
      status: 'partial',
      createdAt: '2026-12-03T00:39:48.775Z',
      updatedAt: '2026-12-03T00:58:45.897Z',
      endedAt: '2026-12-03T00:58:45.897Z',
      traceRunId,
      activities: [],
      approvals: [],
      gaps: ['web:ev-1: matched/unknown_time'],
      claims: [],
      evidence: [
        {
          source: 'web',
          url: 'https://www.kimi.com/help/membership/membership-pricing',
          title: 'Kimi 会员定价说明',
          publishedAt: null,
          provenance: 'live',
          retrievedAt: '2026-12-03T00:44:00.326Z',
          excerpt: '官方定价页面说明了各档套餐计费与刷新规则。',
          domain: 'www.kimi.com',
          snapshotHash: VALID_SHA256,
          snapshotVerified: true,
          attribution: 'matched',
          timeStatus: 'unknown_time',
        },
      ],
      toolCalls: 12,
      modelTurns: 8,
      totalTokens: 45000,
      reportReady: true,
      stage: 5,
      revision: 20,
      reportReview: { revision: 0 },
      plan: {
        taskId: 'inv-claimless-evidence',
        objective: '核对 Kimi Coding Plan 定价',
        sources: ['web'],
        queries: ['Kimi Coding Plan pricing'],
        evidenceRequirements: ['官方定价页'],
        window: { start: '2026-11-21T00:00:00+08:00', end: '2026-11-28T00:00:00+08:00' },
        questions: [{ id: 'q_kimi_price', question: 'Kimi Coding Plan 各档套餐价格是多少？', candidatesRequired: 1 }],
      },
      review: {
        decision: 'needs_evidence',
        issues: [
          'q_kimi_price:evidence_support:官方定价页缺少 published_at，需人工确认生效时间。',
          'q_kimi_price:insufficient',
        ],
        evidenceRefs: [],
      },
      assessment: {
        collection: {
          specifiedCoverage: { attempted: 0, total: 0 },
          candidateCoverage: { covered: 1, total: 1 },
          sources: [],
          questions: [{
            questionId: 'q_kimi_price',
            question: 'Kimi Coding Plan 各档套餐价格是多少？',
            required: 1,
            stopReason: 'candidate_coverage',
            candidates: [{ url: 'https://www.kimi.com/help/membership/membership-pricing', status: 'read' }],
            rounds: [{ query: 'Kimi Coding Plan pricing', strategy: 'official_site', returned: 4, newCandidates: 4 }],
          }],
        },
        findings: [{
          questionId: 'q_kimi_price',
          status: 'insufficient',
          conclusion: '已读取官方定价说明页，但页面未标注发布日期，需人工核对购买页价格。',
          claimIds: [],
        }],
        analysisCoverage: { questions: { processed: 1, total: 1 }, evidence: { linked: 0, total: 0 } },
        review: [{
          questionId: 'q_kimi_price',
          checks: [
            { dimension: 'scope', status: 'pass' },
            { dimension: 'source_identity', status: 'pass' },
            { dimension: 'citation', status: 'not_applicable' },
            { dimension: 'evidence_support', status: 'issue', correction: '官方定价页缺少 published_at，需人工确认生效时间。' },
            { dimension: 'conflicts_and_gaps', status: 'pass' },
            { dimension: 'report_consistency', status: 'pass' },
          ],
          fixes: [{ dimension: 'evidence_support', correction: '官方定价页缺少 published_at，需人工确认生效时间。', claimIds: [], evidenceIds: [] }],
        }],
      },
    };
    runStore.text('reports/' + traceRunId + '.md', '# Kimi / Coding Plan 调查草稿\n\n官方页面未标明 published_at。');
    runStore.write('summary.json', { view: snapshot, reportPath: 'reports/' + traceRunId + '.md' });
    return runId;
  };

  const agentWebId = seedAgentWebRun();
  const localAgentId = seedLocalAgentRun();
  const claimlessInvId = seedClaimlessInvestigationRun();

  const service = new RunService({ root, outputRoot: data.root });
  const app = await startWebServer({ root, port: 0, service });
  const browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(String(error)));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    const ui = new WorkbenchPage(page, app.origin);

    await page.goto(app.origin);
    await page.locator(`[data-session-id="${agentWebId}"]`).click();
    await page.getByText('本地服务已连接', { exact: true }).waitFor();
    await page.locator('#evidence-rail .evidence-card').first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('.workbench').getAttribute('data-has-rail'), 'true');
    assert.equal(await page.locator('#evidence-rail .evidence-card').count(), 1);
    const agentCard = page.locator('#evidence-rail .evidence-card').first();
    const agentCardText = await agentCard.innerText();
    assert.ok(agentCardText.includes('api-docs.deepseek.com'));
    assert.ok(agentCardText.includes('DeepSeek 官方 API 文档：模型 & 价格'));
    assert.ok(agentCardText.includes('SHA-256 已核验'));
    await agentCard.locator('.evidence-detail-toggle').click();
    await agentCard.locator('.evidence-detail-panel').waitFor({ state: 'visible' });
    assert.ok((await agentCard.locator('.evidence-detail-panel').innerText()).includes(VALID_SHA256));

    await page.locator(`[data-session-id="${claimlessInvId}"]`).click();
    await page.locator('#evidence-rail .evidence-card').first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('#evidence-rail .evidence-card').count(), 1);
    assert.ok((await page.locator('#evidence-rail .evidence-card').first().innerText()).includes('Kimi 会员定价说明'));
    assert.ok((await page.locator('.report-metrics-ribbon').innerText()).includes('1 份已验快照哈希'));

    const gateText = await page.locator('.report-gate-card').innerText();
    assert.ok(gateText.includes('证据支撑：官方定价页缺少 published_at'), 'Gate card should translate dimension label to Chinese');
    assert.equal(gateText.includes('q_kimi_price:insufficient'), false, 'Gate card should suppress redundant raw questionId:insufficient lines');
    assert.equal(gateText.includes('q_kimi_price:evidence_support:'), false, 'Gate card should replace raw questionId:dimension prefixes');

    const findingCard = page.locator('.assessment-summary .finding-card').first();
    await findingCard.waitFor({ state: 'visible' });
    const findingText = await findingCard.innerText();
    assert.ok(findingText.includes('待人工核验'));
    assert.ok(findingText.includes('已读取官方定价说明页'));
    assert.ok(findingText.includes('Kimi 会员定价说明'));
    assert.equal(await findingCard.locator('a.finding-source-link').getAttribute('href'), 'https://www.kimi.com/help/membership/membership-pricing');

    await findingCard.locator('[data-followup-question]').click();
    assert.ok((await page.locator('#report-question').inputValue()).includes('Kimi Coding Plan 各档套餐价格是多少？'));
    await findingCard.locator('[data-annotate-question]').click();
    assert.equal(await page.locator('#annotation-editor').evaluate(el => (el as HTMLDetailsElement).open), true);
    assert.equal(await page.locator('#annotation-quote').inputValue(), 'Kimi Coding Plan 各档套餐价格是多少？');

    await page.locator(`[data-session-id="${localAgentId}"]`).click();
    assert.equal(await page.locator('.workbench').getAttribute('data-has-rail'), 'false');
    assert.equal(await page.locator('#evidence-rail').isVisible(), false);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await browser.close();
    await app.close();
  }
});

const isMain = Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  let passed = 0;
  let failed = 0;
  for (const item of localCases) {
    try {
      await item.run();
      passed++;
      console.log('PASS ' + item.name);
    } catch (error) {
      failed++;
      console.error('FAIL ' + item.name + '\n' + (error instanceof Error ? error.stack : String(error)));
    }
  }
  console.log(JSON.stringify({ total: localCases.length, passed, failed, releaseGate: failed === 0 }));
  if (failed > 0) process.exitCode = 1;
}
