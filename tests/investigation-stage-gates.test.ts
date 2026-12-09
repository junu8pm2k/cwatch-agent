import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInvestigation } from '@cwatch/server-core/runtime/investigation';
import { createWebToolDefinitions } from '@cwatch/shared/sources/web-tools';
import { allowedScopedUrl, PreferredWebSource } from '@cwatch/shared/sources/web';
import { ReplayModel } from '@cwatch/shared/agent/models';
import { ToolRegistry } from '@cwatch/shared/tools/registry';
import type { TraceEvent } from '@cwatch/shared/sessions/trace';
import type { Decision, RetrievalResult } from '@cwatch/core/types';
import type { InvestigationAssessment } from '@cwatch/core/types/runs';
import { check, fixture, store, task } from './harness.ts';
import { releaseUrl, reviewChecks } from './tracked-investigation-fixture.ts';

check('integration', 'Tracked investigation gates collection, measures search saturation, and drops a reviewed unsupported claim', async () => {
  const value = task(), data = store(), registry = new ToolRegistry();
  const unavailableUrl = 'https://nodejs.org/en/about';
  value.allowedSources = ['web'];
  value.evidencePolicy = { scope: 'only', sources: [{ url: releaseUrl, kind: 'changelog' }, { url: unavailableUrl, kind: 'official_site' }] };
  const observedArguments: string[] = [];
  await registry.register('web', 'builtin', {
    listTools: async () => createWebToolDefinitions(),
    callTool: async (name, args): Promise<RetrievalResult> => {
      observedArguments.push(String(args.url ?? args.query));
      if (name === 'web_search') return { status: 'success_empty', raw: '', signals: [], searchResults: [], provenance: 'fixture' };
      if (args.url === unavailableUrl) return { status: 'timeout', raw: '', signals: [], provenance: 'fixture', error: 'fixture source timeout' };
      const result = fixture(); result.signals[0].sourceSlug = 'web'; return result;
    }, close: async () => {},
  }, new AbortController().signal);
  const query = 'site:nodejs.org/en/blog/release/v24.0.0 Node.js historical', alt = 'site:nodejs.org/en/about Node.js release dates';
  const question = (id: string) => ({ id, question: id, candidatesRequired: 1 });
  const tool = (name: string, args: Record<string, unknown> = {}): Decision => ({ kind: 'call_tool', name, args });
  const steps: Decision[] = [
    tool('workflow__collection_status'),
    tool('workflow__save_plan', { taskId: value.taskId, objective: 'check gates', sources: value.allowedSources, queries: [query, alt], evidenceRequirements: ['release URL'], window: { start: value.window.start, end: value.window.end }, questions: [question('release'), question('history')] }),
    tool('workflow__collection_status'),
    tool('web_search', { query, limit: 3, questionId: 'history', strategy: 'historical' }),
    tool('workflow__analyze'),
    tool('web_fetch', { url: releaseUrl, questionId: 'release' }), tool('web_fetch', { url: unavailableUrl, questionId: 'release' }),
    tool('workflow__collection_status'),
    tool('web_search', { query, limit: 3, questionId: 'history', strategy: 'historical' }),
    tool('web_search', { query: alt, limit: 3, questionId: 'history', strategy: 'alternate_terms' }),
    tool('workflow__analyze'), tool('workflow__submit_analysis', { findings: [{ questionId: 'history', status: 'insufficient', conclusion: '缺历史资料。', claimIds: [] }] }),
    tool('workflow__submit_analysis'), tool('workflow__review', { assessments: [{ questionId: 'release', checks: reviewChecks.slice(0, 5) }] }),
    tool('workflow__review'), tool('workflow__draft', { claimIds: [] }), { kind: 'respond', text: '保存草稿。' },
  ];
  let turn = 0;
  try {
    const result = await runInvestigation(value, { decide: async input => {
      const current = steps[turn++];
      if (current.kind !== 'call_tool') return current;
      const lookup = (name: string) => input.state.observations.filter(row => row.name === name).map(row => row.result);
      if (turn === 2) {
        assert.deepEqual(lookup('workflow__collection_status'), [{
          status: 'plan_not_submitted',
          submitted: false,
          instruction: 'Call workflow__save_plan and wait for submitted=true before collecting evidence.',
        }]);
      }
      if (turn === 4) {
        const progress = lookup('workflow__collection_status').at(-1) as InvestigationAssessment['collection'];
        assert.deepEqual(progress?.specifiedCoverage, { attempted: 0, total: 2 });
        assert.deepEqual(progress?.questions.map(question => question.questionId), ['release', 'history']);
      }
      if (turn === 9) {
        const status = lookup('workflow__collection_status').at(-1) as NonNullable<InvestigationAssessment['collection']>;
        assert.deepEqual(status.questions[0].candidates, [
          { url: releaseUrl, status: 'read' },
          { url: unavailableUrl, status: 'failed' },
        ]);
        assert.equal(status.questions[0].stopReason, 'candidate_coverage');
      }
      if (turn === 13) {
        const analysis = lookup('workflow__analyze') as Array<{ claims?: Array<{ id: string }> }>;
        assert.equal(analysis.at(-1)?.claims?.length, 1);
        current.args.findings = [{ questionId: 'release', status: 'verified', conclusion: '没有依据的跨时间对比。', claimIds: [analysis.at(-1)!.claims![0].id] }, { questionId: 'history', status: 'insufficient', conclusion: '缺历史资料。', claimIds: [] }];
      }
      if (turn === 15) {
        assert.match(JSON.stringify(lookup('workflow__review')), /fewer|too_small|schema|invalid/);
        current.args.assessments = [{ questionId: 'release', checks: reviewChecks.map(check => check.dimension === 'evidence_support' ? { ...check, status: 'issue', correction: '证据只支持一个日期。' } : check) }, { questionId: 'history', checks: reviewChecks }];
      }
      return current;
    } }, registry, data, 'replay');
    assert.equal(result.status, 'partial', result.error);
    assert.deepEqual(observedArguments, [releaseUrl, unavailableUrl, query, alt]);
    const audit = data.read<InvestigationAssessment>('assessments/' + result.runId + '.json', {});
    assert.deepEqual(audit.collection?.specifiedCoverage, { attempted: 2, total: 2 });
    assert.deepEqual(audit.collection?.questions.map(question => question.stopReason), ['candidate_coverage', 'no_new_candidates']);
    assert.equal(audit.findings?.find(row => row.questionId === 'release')?.status, 'insufficient');
    assert.deepEqual(audit.analysisCoverage, { questions: { processed: 2, total: 2 }, evidence: { linked: 0, total: 0 } });
    assert.equal(audit.review?.[0].fixes[0].evidenceIds.length, 1);
    assert.deepEqual(data.read('claims/' + result.runId + '.json', []), []);
    const report = readFileSync(data.path(result.report!), 'utf8');
    assert.match(report, /多策略搜索无新增结果/);
    assert.match(report, /证据只支持一个日期/);
    assert.doesNotMatch(report, /没有依据的跨时间对比/);
  } finally { await registry.close(); }
});

check('integration', 'Tracked review preserves observed details and readable URLs for already-insufficient findings while deduplicating draft gaps', async () => {
  const value = task(), data = store(), registry = new ToolRegistry();
  const pricingUrl = 'https://nodejs.org/en/about';
  value.allowedSources = ['web'];
  value.evidencePolicy = { scope: 'prefer', sources: [] };
  await registry.register('web', 'builtin', {
    listTools: async () => createWebToolDefinitions(),
    callTool: async (name): Promise<RetrievalResult> => name === 'web_search'
      ? {
          status: 'success_with_data', raw: '', signals: [], provenance: 'fixture',
          searchResults: [{ url: pricingUrl, title: 'Official Pricing Page', snippet: 'Input $2 / Output $8', published_at: null, retrieved_at: value.window.end }],
        }
      : {
          status: 'success_with_data', raw: 'pricing page body', signals: [], provenance: 'fixture',
          pages: [{ url: pricingUrl, title: 'Official Pricing Page', text: 'Current pricing: Input $2 / Output $8.', published_at: null, retrieved_at: value.window.end, truncated: false }],
        },
    close: async () => {},
  }, new AbortController().signal);
  const tool = (name: string, args: Record<string, unknown> = {}): Decision => ({ kind: 'call_tool', name, args });
  try {
    const model = new ReplayModel([
      tool('workflow__save_plan', {
        taskId: value.taskId, objective: 'preserve manual-review findings', sources: value.allowedSources,
        queries: ['pricing'], evidenceRequirements: ['pricing URL'], window: { start: value.window.start, end: value.window.end },
        questions: [{ id: 'q_price', question: '窗口内价格与套餐条款是什么？', candidatesRequired: 1 }],
      }),
      tool('web_search', { query: 'pricing', limit: 3, questionId: 'q_price', strategy: 'official_site' }),
      tool('web_fetch', { url: pricingUrl }),
      tool('web_fetch', { url: pricingUrl }),
      tool('workflow__analyze'),
      tool('workflow__submit_analysis', {
        findings: [{
          questionId: 'q_price',
          status: 'insufficient',
          conclusion: '已读取官方定价页，显示当前输入 $2、输出 $8，但页面缺少 published_at。',
          claimIds: [],
        }],
      }),
      tool('workflow__review', {
        assessments: [{
          questionId: 'q_price',
          checks: reviewChecks.map(c => c.dimension === 'evidence_support'
            ? { ...c, status: 'issue', correction: '缺少可靠发布日期，需人工确认生效时间。' }
            : c),
        }],
      }),
      tool('workflow__draft', { claimIds: [] }),
      { kind: 'respond', text: '已生成草稿。' },
    ]);
    const result = await runInvestigation(value, model, registry, data, 'replay');
    assert.ok(result.report, result.error);
    const report = readFileSync(data.path(result.report!), 'utf8');
    assert.match(report, /已读取官方定价页，显示当前输入 \$2、输出 \$8/);
    assert.match(report, /缺少可靠发布日期，需人工确认生效时间/);
    assert.match(report, new RegExp(pricingUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const discoveryCount = report.match(/web:discovery_only:/g)?.length ?? 0;
    assert.equal(discoveryCount, 1, 'Duplicate discovery_only gaps should be deduplicated in draft report');
  } finally {
    await registry.close();
  }
});

check('integration', 'Tracked collection auto-attributes fetched search results, allows parallel searches, blocks lazy single-search exit, and enforces search cap', async () => {
  const value = task(), data = store(), registry = new ToolRegistry();
  const entryUrl = 'https://nodejs.org/en/blog/release';
  const pageA = releaseUrl;
  const pageB = entryUrl + '/v25.0.0';
  const failedPage = entryUrl + '/v26.0.0';
  value.allowedSources = ['web'];
  value.evidencePolicy = { scope: 'only', sources: [{ url: entryUrl, kind: 'changelog' }] };
  const fetched: string[] = [];
  const searched: string[] = [];
  let searchSeq = 0;
  await registry.register('web', 'builtin', {
    listTools: async () => createWebToolDefinitions(),
    callTool: async (name, args): Promise<RetrievalResult> => {
      if (name === 'web_search') {
        searched.push(String(args.query));
        searchSeq++;
        const urls = args.questionId === 'q_auto'
          ? (String(args.query).includes('q1') ? [pageA] : [pageB])
          : [`${entryUrl}/hit-${searchSeq}`];
        return {
          status: 'success_with_data', raw: '', signals: [], provenance: 'fixture',
          searchResults: urls.map(url => ({ url, title: 'Release', snippet: '', published_at: null, retrieved_at: value.window.end })),
        };
      }
      const url = String(args.url);
      fetched.push(url);
      if (url === failedPage) return { status: 'unknown', raw: '', signals: [], provenance: 'fixture', error: 'unknown:web_result_error' };
      return {
        status: 'success_with_data', raw: 'body', signals: [], provenance: 'fixture',
        pages: [{ url, title: 'Release', text: 'Official release notes for ' + url, published_at: null, retrieved_at: value.window.end, truncated: false }],
      };
    },
    close: async () => {},
  }, new AbortController().signal);
  const q = (suffix: string) => `site:nodejs.org/en/blog/release Node.js ${suffix}`;
  const tool = (name: string, args: Record<string, unknown> = {}): Decision => ({ kind: 'call_tool', name, args });
  try {
    const model = new ReplayModel([
      tool('workflow__save_plan', {
        taskId: value.taskId, objective: 'verify streamlined tracked collection', sources: value.allowedSources,
        queries: [q('q1'), q('q2')], evidenceRequirements: ['release URLs'], window: { start: value.window.start, end: value.window.end },
        questions: [
          { id: 'q_auto', question: 'Which versions shipped?', candidatesRequired: 2 },
          { id: 'q_lazy', question: 'Any deprecation notes?', candidatesRequired: 1 },
          { id: 'q_cap', question: 'Any unverified rumors?', candidatesRequired: 2 },
        ],
      }),
      tool('web_fetch', { url: entryUrl }),
      // Same-question parallel searches in one turn must both succeed without assess_search.
      {
        kind: 'call_tools',
        calls: [
          { sdkToolCallId: 's1', name: 'web_search', args: { query: q('q1'), limit: 3, questionId: 'q_auto', strategy: 'official_site' } },
          { sdkToolCallId: 's2', name: 'web_search', args: { query: q('q2'), limit: 3, questionId: 'q_auto', strategy: 'changelog' } },
        ],
      },
      // Fetching search results without explicit questionId auto-attributes them to q_auto.
      {
        kind: 'call_tools',
        calls: [
          { sdkToolCallId: 'f1', name: 'web_fetch', args: { url: pageA } },
          { sdkToolCallId: 'f2', name: 'web_fetch', args: { url: pageB } },
        ],
      },
      // Follow-up cross_check search after q_auto reaches candidate_coverage remains allowed within the 4-round cap.
      tool('web_search', { query: q('q_auto_crosscheck'), limit: 3, questionId: 'q_auto', strategy: 'cross_check' }),
      // Single search on q_lazy without fetching must NOT allow analyze yet.
      tool('web_search', { query: q('lazy1'), limit: 3, questionId: 'q_lazy', strategy: 'official_site' }),
      tool('workflow__analyze'),
      // Second distinct strategy on q_lazy satisfies search_saturated without forcing garbage fetches.
      tool('web_search', { query: q('lazy2'), limit: 3, questionId: 'q_lazy', strategy: 'alternate_terms' }),
      // Failed fetch with explicit questionId on q_cap must NOT satisfy candidate_coverage.
      tool('web_fetch', { url: failedPage, questionId: 'q_cap' }),
      // 4 searches hit per-question search_limit; 5th is blocked.
      tool('web_search', { query: q('cap1'), limit: 3, questionId: 'q_cap', strategy: 'official_site' }),
      tool('web_search', { query: q('cap2'), limit: 3, questionId: 'q_cap', strategy: 'documentation' }),
      tool('web_search', { query: q('cap3'), limit: 3, questionId: 'q_cap', strategy: 'changelog' }),
      tool('web_search', { query: q('cap4'), limit: 3, questionId: 'q_cap', strategy: 'alternate_terms' }),
      tool('web_search', { query: q('cap5'), limit: 3, questionId: 'q_cap', strategy: 'cross_check' }),
      tool('workflow__analyze'),
      tool('workflow__submit_analysis', {
        findings: [
          { questionId: 'q_auto', status: 'insufficient', conclusion: '已读页面，待提炼。', claimIds: [] },
          { questionId: 'q_lazy', status: 'insufficient', conclusion: '两策略均未找到相关内容。', claimIds: [] },
          { questionId: 'q_cap', status: 'insufficient', conclusion: '达到搜索上限且候选访问失败。', claimIds: [] },
        ],
      }),
      tool('workflow__review', {
        assessments: [
          { questionId: 'q_auto', checks: reviewChecks },
          { questionId: 'q_lazy', checks: reviewChecks },
          { questionId: 'q_cap', checks: reviewChecks },
        ],
      }),
      tool('workflow__draft', { claimIds: [] }),
      { kind: 'respond', text: '已生成草稿。' },
    ]);
    const result = await runInvestigation(value, model, registry, data, 'replay');
    assert.ok(result.report, result.error);
    const trace = data.lines<TraceEvent>('traces/' + result.runId + '.jsonl');
    const blocks = trace.filter(event => event.type === 'pre_tool_use_response' && event.data.action === 'block').map(event => String(event.data.reason));
    assert.deepEqual(blocks, [
      'policy_block: search_question_already_stopped',
    ]);
    const analyzeFailed = trace.find(event => event.type === 'observation_added' && event.data.name === 'workflow__analyze' && String((event.data.observation as { error?: string })?.error).includes('search_pending:q_lazy'));
    assert.ok(analyzeFailed, 'Single un-fetched search must block premature analyze');
    const audit = data.read<InvestigationAssessment>('assessments/' + result.runId + '.json', {});
    const byId = new Map(audit.collection?.questions.map(item => [item.questionId, item]));
    assert.equal(byId.get('q_auto')?.stopReason, 'candidate_coverage');
    assert.equal(byId.get('q_auto')?.rounds.length, 3);
    assert.deepEqual(byId.get('q_auto')?.candidates.map(c => c.url), [pageA, pageB]);
    assert.equal(byId.get('q_lazy')?.stopReason, 'search_saturated');
    assert.equal(byId.get('q_cap')?.stopReason, 'search_limit');
    assert.deepEqual(byId.get('q_cap')?.candidates, [{ url: failedPage, status: 'failed' }]);
    assert.deepEqual(fetched, [entryUrl, pageA, pageB, failedPage]);
    assert.equal(searched.length, 9);
    assert.ok(!trace.some(event => event.type === 'pre_tool_use_request' && event.data.toolName === 'workflow__assess_search'));
  } finally { await registry.close(); }
});

check('integration', 'Tracked investigation reserves finish tools and preserves unattempted URLs when fetch budget is exhausted', async () => {
  const value = task(), data = store(), registry = new ToolRegistry();
  value.allowedSources = ['web'];
  value.evidencePolicy = { scope: 'prefer', sources: [{ url: releaseUrl, kind: 'changelog' }, { url: 'https://nodejs.org/about', kind: 'official_site' }] };
  await registry.register('web', 'builtin', {
    listTools: async () => createWebToolDefinitions(),
    callTool: async () => ({ status: 'success_empty', raw: '', signals: [], provenance: 'fixture' }), close: async () => {},
  }, new AbortController().signal);
  try {
    const model = new ReplayModel([
      { kind: 'call_tool', name: 'workflow__save_plan', args: { taskId: value.taskId, objective: 'budget test', sources: value.allowedSources, queries: ['Node.js'], evidenceRequirements: ['official history'], window: { start: value.window.start, end: value.window.end }, questions: [{ id: 'history', question: '历史版本是什么？', candidatesRequired: 1 }] } },
      { kind: 'call_tool', name: 'web_fetch', args: { url: releaseUrl } },
      { kind: 'call_tool', name: 'workflow__analyze', args: {} },
      { kind: 'call_tool', name: 'workflow__submit_analysis', args: { findings: [{ questionId: 'history', status: 'insufficient', conclusion: '未取得资料。', claimIds: [] }] } },
      { kind: 'call_tool', name: 'workflow__review', args: { assessments: [{ questionId: 'history', checks: reviewChecks }] } },
      { kind: 'call_tool', name: 'workflow__draft', args: { claimIds: [] } },
      { kind: 'respond', text: '已生成草稿。' },
    ]);
    const result = await runInvestigation(value, model, registry, data, 'replay', { maxSameToolCalls: 1 });
    assert.equal(result.status, 'partial', result.error);
    const audit = data.read<InvestigationAssessment>('assessments/' + result.runId + '.json', {});
    assert.deepEqual(audit.collection?.specifiedCoverage, { attempted: 1, total: 2 });
    assert.equal(audit.collection?.sources[1].status, 'not_attempted');
    assert.equal(audit.collection?.questions[0].stopReason, 'budget');
  } finally { await registry.close(); }
});

check('contract', 'Strict specified sources keep search and fetch within the selected origin and path', async () => {
  const urls = ['https://docs.example.com/forum/releases'];
  assert.equal(allowedScopedUrl('https://docs.example.com/forum/releases/posts/2', ['docs.example.com'], urls).pathname, '/forum/releases/posts/2');
  assert.throws(() => allowedScopedUrl('https://docs.example.com/forum/releases-unrelated', ['docs.example.com'], urls), /outside_specified/);
  assert.throws(() => allowedScopedUrl('https://sub.docs.example.com/forum/releases', ['docs.example.com'], urls), /outside_specified/);
  assert.throws(() => allowedScopedUrl('https://docs.example.com/forum/releases/%252e%252e/private', ['docs.example.com'], urls), /outside_specified/);
  const value = task();
  const web = new PreferredWebSource({ slug: 'web', allowedDomains: ['docs.example.com'], urls, restrictToUrls: true });
  assert.equal(web.validateScope('web_search', { query: 'site:docs.example.com Node.js' }, value), 'web_query_outside_specified_sources');
  assert.equal(web.validateScope('web_search', { query: 'site:docs.example.com/forum/releases Node.js' }, value), undefined);
  assert.equal(web.validateScope('web_fetch', { url: 'https://docs.example.com/forum' }, value), 'web_url_outside_scope');
});
