import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type FileStore } from "@cwatch/shared/sessions/storage";
import { check, CountingClient, deferred, emptySchema, fixture, json, store, task, waitTick } from './harness.ts';
import { PiModel } from "@cwatch/shared/agent/models";
import { createPiRuntime } from '@cwatch/shared/agent/backend/pi/model-runtime';
import { runPiSession } from '@cwatch/shared/agent/backend/pi/session';
import { runInvestigation, replayState, type RuntimeOptions } from "@cwatch/server-core/runtime/investigation";
import { runAgent } from "@cwatch/server-core/runtime/agent";
import { ToolRegistry } from "@cwatch/shared/tools/registry";
import { ActionPolicy, ApprovalManager } from "@cwatch/shared/agent/core/permission-manager";
import { validateTrace, type TraceEvent } from "@cwatch/shared/sessions/trace";
import { StructuredTraceSchema } from '@cwatch/shared/sessions/structured-trace';
import { langfusePayload } from '@cwatch/shared/sessions/langfuse';
import { hash, type CompetitorTask, type Decision, type GenericTask, type ModelInput } from "@cwatch/core/types";
import { PrerequisiteManager } from '@cwatch/shared/agent/core/prerequisite-manager';

type Step = Exclude<Decision, { kind: 'call_tools' }> | { calls: Array<{ id?: string; name: string; args: unknown }>; finish?: string; text?: string; thinking?: string; usage?: Options['usage'] } | { http: number } | { hold: true };
let providerSequence = 0;
const op = (action: 'collect' | 'modify' | 'send' | 'publish' = 'collect') => ({ name: 'op', description: 'test source', action, inputSchema: emptySchema });
const plan = (value = { ...task(), allowedSources: ['official'] }) => ({ ...json<Decision[]>('fixtures/model-script.json')[0], args: { ...json('fixtures/model-script.json')[0].args, taskId: value.taskId, sources: value.allowedSources } }) as Decision;
const call = (name: string, args: Record<string, unknown> = {}): Decision => ({ kind: 'call_tool', name, args });
const done: Decision = { kind: 'respond', text: 'Saved.' };
const full = (value?: CompetitorTask): Step[] => [plan(value), call('mcp__official__op'), call('workflow__analyze'), call('workflow__review'), call('workflow__draft', { narrative: 'Fixture report.', claimIds: '$analyzed_claim_ids' }), done];
const withoutStatusClock = (messages: any[]) => messages.map(message =>
  typeof message.content === 'string' && message.content.startsWith('<agent_status>\n')
    ? { ...message, content: message.content.replace(/^当前时间：.*\n/m, '') } : message);

interface Options {
  runtime?: RuntimeOptions; client?: CountingClient; task?: CompetitorTask;
  agentTask?: GenericTask;
  reasoningEffort?: 'low';
  providerMaxRetries?: number;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } } | null;
  signal?: AbortSignal; policy?: ActionPolicy; approvals?: ApprovalManager;
  setup?: (registry: ToolRegistry, data: FileStore, source: CountingClient) => Promise<void>;
  memoryResponse?: string;
  memorySteps?: Step[];
  handoffResponse?: (request: any) => string;
  providerError?: (request: any, index: number) => { status: number; message: string; code?: string } | undefined;
  onRequest?: (request: any, index: number, registry: ToolRegistry, data: FileStore) => Promise<void> | void;
}
async function sessionCase(steps: Step[], options: Options = {}) {
  const value = options.task ?? { ...task(), allowedSources: ['official'] };
  const registry = new ToolRegistry(), data = store();
  const source = options.client ?? new CountingClient([op()], async () => fixture());
  await registry.register('official', 'mcp', source, new AbortController().signal);
  await options.setup?.(registry, data, source);
  const requests: any[] = [];
  let scriptIndex = 0, memoryIndex = 0;
  const serverErrors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')); requests.push(request);
      await options.onRequest?.(request, requests.length, registry, data);
      const injected = options.providerError?.(request, requests.length);
      if (injected) { res.writeHead(injected.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: injected.message, code: injected.code, type: 'invalid_request_error' } })); return; }
      const memoryRequest = JSON.stringify(request.messages[0]).includes('SESSION MEMORY UPDATE.');
      const summaryRequest = memoryRequest || String(request.messages[0]?.content).startsWith('Create a continuation record');
      const handoffRequest = String(request.messages[0]?.content).startsWith('Select verbatim evidence from archived tool results');
      const step = handoffRequest ? { kind: 'respond' as const, text: options.handoffResponse?.(request) ?? '{"results":[]}' }
        : memoryRequest && options.memorySteps ? structuredClone(options.memorySteps[memoryIndex++]) : summaryRequest ? { kind: 'respond' as const, text: memoryRequest && options.memoryResponse !== undefined ? options.memoryResponse : JSON.stringify({ userGoal: 'The investigation plan is saved.', completedWork: ['Saved investigation plan'], keyFiles: [], errorsAndFixes: [], unfinishedTasks: ['Finish evidence-backed draft'], nextSteps: ['Continue collecting, then analyze, review and draft using exact tool-returned claim IDs'], references: [], sourceGaps: [] }) } : structuredClone(steps[scriptIndex++]);
      if (!step) throw new Error('unexpected extra provider request');
      if ('hold' in step) return;
      if ('http' in step) { res.writeHead(step.http, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'fixture provider failure', type: 'fixture' } })); return; }
      if ('kind' in step && step.kind === 'call_tool' && step.args.claimIds === '$analyzed_claim_ids') {
        const analysisCall = request.messages.flatMap((message: any) => message.tool_calls ?? []).findLast((item: any) => item.function.name === 'workflow__analyze');
        step.args.claimIds = JSON.parse(request.messages.find((message: any) => message.role === 'tool' && message.tool_call_id === analysisCall.id).content).claims.map((claim: any) => claim.id);
      }
      if ('kind' in step && step.kind === 'call_tool' && step.name === 'session__read_tool_result' && step.args.entryId === '$first_source_result') {
        const transcriptFile = readdirSync(data.path('sessions')).find(name => name.endsWith('.jsonl'))!;
        const original = data.lines<any>('sessions/' + transcriptFile).find(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'mcp__official__op');
        step.args.entryId = original.id; step.args.toolCallId = original.message.toolCallId;
      }
      if ('kind' in step && step.kind === 'call_tool' && step.name === 'session__read_transcript' && step.args.throughEntryId === '$latest_compact') {
        const transcriptFile = readdirSync(data.path('sessions')).find(name => name.endsWith('.jsonl'))!;
        const boundary = data.lines<any>('sessions/' + transcriptFile).filter(entry => entry.type === 'compaction').at(-1);
        step.args.throughEntryId = JSON.parse(boundary.summary).transcript.throughEntryId;
      }
      const calls = 'calls' in step ? step.calls : step.kind === 'call_tool' ? [step] : [];
      const delta = calls.length
        ? { role: 'assistant', ...('text' in step ? { content: step.text } : {}), tool_calls: calls.map((item, index) => ({ index, id: 'id' in item ? item.id : 'call-' + requests.length + '-' + index, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } })) }
        : { role: 'assistant', content: 'kind' in step && step.kind === 'respond' ? step.text : 'text' in step ? step.text : '', ...('thinking' in step ? { reasoning_content: step.thinking } : {}) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = { id: 'fixture-' + requests.length, object: 'chat.completion.chunk', created: 1, model: 'fixture-session', choices: [{ index: 0, delta, finish_reason: null as string | null }] };
      res.write('data: ' + JSON.stringify(chunk) + '\n\n');
      const reportedUsage = 'usage' in step ? step.usage : options.usage;
      res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'calls' in step && step.finish ? step.finish : calls.length ? 'tool_calls' : 'stop' }], usage: reportedUsage === null ? undefined : reportedUsage ?? { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }) + '\n\n');
      res.end('data: [DONE]\n\n');
    } catch (error) { serverErrors.push(error); if (!res.headersSent) res.writeHead(500); res.end('fixture server failure'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  try {
    const model = PiModel.fromEnvironment({ MODEL_PROVIDER: 'fixture-session-' + ++providerSequence, MODEL_ID: 'fixture-session', API_KEY: 'fixture-session-key', BASE_URL: 'http://127.0.0.1:' + address.port + '/v1' },
      { reasoningEffort: options.reasoningEffort, providerMaxRetries: options.providerMaxRetries });
    // The investigation must use the SDK session, never fall back to completeSimple/decide.
    model.decide = async () => { throw new Error('single-step Pi path must not run'); };
    // Most cases isolate business/compaction behavior; memory cases explicitly enable maintenance.
    const runOptions = { timeoutMs: 30_000, sessionMemory: false as const, ...options.runtime };
    const result = options.agentTask
      ? await runAgent(options.agentTask, model, registry, data, 'replay', runOptions, options.signal, options.policy, options.approvals)
      : await runInvestigation(value, model, registry, data, 'replay', runOptions, options.signal, options.policy, options.approvals);
    assert.deepEqual(serverErrors, []);
    const events = data.lines<TraceEvent>('traces/' + result.runId + '.jsonl');
    assert.equal(events[0].data.engine, 'pi-agent-session');
    assert.deepEqual(validateTrace(events, ['fixture-session-key']), []);
    assert.ok(requests.every(request => (request.tools ?? []).every((tool: any) => /^(mcp__official__|workflow__|session__)/.test(tool.function.name) || ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'].includes(tool.function.name))));
    return { result, events, data, requests, source, state: replayState(data, result.runId) };
  } finally {
    await registry.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
check('integration', 'Pi AgentSession owns complete tool loop, usage and normalized audit replay', async () => {
  const value = { ...task(), allowedSources: ['official'] };
  const actual = await sessionCase(full(value));
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.requests.length, 6); assert.equal(actual.source.calls.length, 1);
  assert.ok(actual.requests.every(request => request.reasoning_effort === undefined));
  assert.equal(actual.state.observations.length, 5); assert.equal(actual.state.decisions.length, 6);
  assert.equal(actual.requests[1].messages.filter((message: any) => message.role === 'tool').length, 1);
  assert.equal((actual.events.find(event => event.type === 'usage_reported')!.data.modelUsage as unknown[]).length, 6);
});

check('integration', 'Pi appends one host agent status and refreshes stages and actual tool budgets', async () => {
  const actual = await sessionCase(full(), { runtime: { maxSameToolCalls: 1 } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const statuses = actual.requests.map(request => {
    const matches = request.messages.filter((message: any) => typeof message.content === 'string' && message.content.startsWith('<agent_status>\n'));
    assert.equal(matches.length, 1);
    assert.equal(matches[0].role, 'user');
    assert.equal(matches[0], request.messages.at(-1));
    assert.match(matches[0].content, /当前时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \+08:00/);
    return matches[0].content as string;
  });
  assert.match(statuses[0], /当前阶段：plan[\s\S]*下一步：.*workflow__save_plan/);
  assert.match(statuses[1], /当前阶段：collection/);
  assert.match(statuses[2], /mcp__official__op 已用 1\/1，剩余 0 次/);
  assert.ok(!actual.requests[2].tools.some((tool: any) => tool.function.name === 'mcp__official__op'));
  assert.match(statuses[3], /当前阶段：review[\s\S]*下一步：.*workflow__review/);
  assert.match(statuses[4], /当前阶段：draft[\s\S]*下一步：.*workflow__draft/);
  assert.match(statuses[5], /当前阶段：draft_saved/);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.ok(!entries.some(entry => entry.type === 'message' && JSON.stringify(entry.message.content).includes('<agent_status>')));
  assert.ok(!actual.requests.some(request => JSON.stringify(request.messages).includes('WORKING MEMORY')));
});

check('integration', 'provider transport retries a transient HTTP failure within the same turn without replaying tools', async () => {
  const agentTask: GenericTask = { kind: 'agent', taskId: 'retry-provider', instruction: 'Read the source and report the result.',
    allowedSources: ['official'] };
  const actual = await sessionCase([call('mcp__official__op'), done], { agentTask, providerMaxRetries: 2,
    providerError: (_request, index) => index === 2 ? { status: 503, message: 'Service temporarily unavailable' } : undefined });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.requests.length, 3);
  assert.deepEqual(actual.requests[1].messages, actual.requests[2].messages);
  assert.equal(actual.source.calls.length, 1);
  assert.equal(actual.events.filter(event => event.type === 'model_requested').length, 2);
});

check('integration', 'an oversized final answer is revised without rerunning tools and only the verified reply is delivered', async () => {
  const agentTask: GenericTask = { kind: 'agent', taskId: 'short-answer', instruction: 'Give a short answer from the source.',
    allowedSources: ['official'], responseCharacterLimit: 3 };
  const actual = await sessionCase([call('mcp__official__op'), { kind: 'respond', text: '甲乙丙丁' },
    { kind: 'respond', text: '甲🙂\n乙' }], { agentTask, reasoningEffort: 'low' });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.result.response, '甲🙂\n乙');
  assert.equal(actual.source.calls.length, 1);
  assert.equal(actual.requests.length, 3);
  assert.ok(actual.requests.every(request => request.reasoning_effort === 'low'));
  assert.equal(actual.requests[2].tools?.length ?? 0, 0);
  assert.match(JSON.stringify(actual.requests[2].messages.at(-2).content), /maximum of 3/);
  assert.match(actual.requests[2].messages.at(-1).content, /<agent_status>[\s\S]*按用户的长度要求修订答复/);
  assert.equal(actual.events.filter(event => event.type === 'model_requested').length, 3);
  assert.deepEqual(actual.events.filter(event => event.type === 'response_revision_requested').map(event => event.data), [{ iteration: 1, length: 4, limit: 3 }]);
  assert.deepEqual(actual.state.decisions.filter(decision => decision.kind === 'respond'), [{ kind: 'respond', text: '甲🙂\n乙' }]);
});

check('contract', 'a second oversized response is rejected without delivering a partial answer', async () => {
  const agentTask: GenericTask = { kind: 'agent', taskId: 'still-too-long', instruction: 'Give a short answer.',
    allowedSources: [], responseCharacterLimit: 3 };
  const actual = await sessionCase([{ kind: 'respond', text: '甲乙丙丁' }, { kind: 'respond', text: '戊己庚辛' }], { agentTask });
  assert.equal(actual.result.status, 'failed');
  assert.match(actual.result.error ?? '', /response_character_limit: 4\/3 after one revision/);
  assert.equal(actual.result.response, undefined);
  assert.equal(actual.requests.length, 2);
  assert.equal(actual.state.decisions.length, 0);
});

check('integration', 'real Pi subprocess uses all seven SDK builtins through host policy before the investigation workflow', async () => {
  const workspace = store();
  writeFileSync(resolve(workspace.root, 'input.txt'), 'local-input-marker\n');
  const actual = await sessionCase([
    call('read', { path: 'input.txt' }),
    call('write', { path: 'working.txt', content: 'initial-marker\n' }),
    call('edit', { path: 'working.txt', edits: [{ oldText: 'initial-marker', newText: 'updated-marker' }] }),
    call('bash', { command: "printf 'sdk-shell-marker'" }),
    call('grep', { path: '.', pattern: 'updated-marker' }),
    call('find', { path: '.', pattern: '*.txt' }),
    call('ls', { path: '.' }),
    ...full(),
  ], { runtime: { workspaceRoot: workspace.root }, policy: new ActionPolicy('allow-all') });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(readFileSync(resolve(workspace.root, 'working.txt'), 'utf8'), 'updated-marker\n');
  for (const name of ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']) {
    assert.ok(actual.requests[0].tools.some((tool: any) => tool.function.name === name));
    assert.ok(actual.events.some(event => event.type === 'backend_started' && event.data.backend === 'pi.builtin.' + name));
    assert.ok(actual.data.executions().some(record => record.toolBinding.proxy_name === name && record.toolBinding.source_slug === 'pi' && record.execute_count === 1));
  }
  const nativeRead = actual.requests[1].messages.find((message: any) => message.role === 'tool');
  assert.match(nativeRead.content, /local-input-marker/);
  assert.ok(!nativeRead.content.includes('pi_builtin_result'));
  assert.deepEqual(validateTrace(actual.events, ['fixture-session-key']), []);
});

check('integration', 'Stable system and tool definitions repeat while provider cache telemetry preserves full token accounting', async () => {
  const actual = await sessionCase(full(), { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 } } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.ok(actual.requests.every(request => JSON.stringify(request.messages[0]) === JSON.stringify(actual.requests[0].messages[0])));
  assert.ok(actual.requests.every(request => JSON.stringify(request.tools) === JSON.stringify(actual.requests[0].tools)));
  const contexts = actual.events.filter(event => event.type === 'context_prepared');
  assert.equal(new Set(contexts.map(event => event.data.prefixHash)).size, 1);
  assert.equal(new Set(contexts.map(event => event.data.toolsetHash)).size, 1);
  const usages = actual.events.filter(event => event.type === 'model_usage');
  assert.ok(usages.every(event => (event.data.cache as any).readTokens === 60 && (event.data.cache as any).creationTokens === 10));
  assert.ok(usages.every(event => (event.data.usage as any).input === 30 && (event.data.cache as any).reportedCacheReadInputShare === .6));
  const totals = actual.events.find(event => event.type === 'usage_reported')!.data;
  assert.equal(totals.totalTokens, 120 * actual.requests.length);
  assert.equal((totals.cacheUsage as any).byPurpose.turn.readTokens, 60 * actual.requests.length);
  assert.equal((totals.cacheUsage as any).financialSavings, 'not_estimated');
  // Unknown compatible servers receive only fields chosen by the SDK; no invented cache protocol.
  assert.ok(actual.requests.every(request => !request.prompt_cache_key && !request.prompt_cache_retention && !JSON.stringify(request).includes('cache_control')));
});

check('contract', 'Disabling SDK cache controls retains transcript history, normal usage accounting and explicit request metadata', async () => {
  const actual = await sessionCase(full(), { runtime: { promptCache: 'none' }, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  const requests = entries.filter(entry => entry.customType === 'cwatch.model_request');
  assert.ok(requests.every(entry => entry.data.promptCache.requestedRetention === 'none' && entry.data.promptCache.providerSupport === 'not_asserted'));
  assert.equal(entries.filter(entry => entry.type === 'message').length, 12);
  assert.equal(actual.events.find(event => event.type === 'usage_reported')!.data.totalTokens, actual.requests.length * 120);
  assert.equal((actual.events.find(event => event.type === 'usage_reported')!.data.cacheUsage as any).byPurpose.turn.reuseReportedResponses, actual.requests.length);
});

function reactiveSteps(): Step[] {
  const steps = full();
  steps.splice(1, 1, ...[1, 2, 3].map(index => ({ calls: [{ name: 'mcp__official__op', args: { index } }], text: 'Retained investigation reasoning ' + index + ': ' + 'a'.repeat(6000) })));
  return steps;
}
const reactiveSource = () => new CountingClient([{ ...op(), inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'], additionalProperties: false } }], async () => { const value = fixture(); value.raw = 'source-original:' + 'r'.repeat(6000); return value; });

check('integration', 'Explicit provider context rejection below the proactive threshold compacts and retries without repeating completed tools', async () => {
  let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), providerError: request => request.tools?.length && ++business === 5 ? { status: 400, message: 'maximum context length is 32000 tokens; requested 33000', code: 'context_length_exceeded' } : undefined });
  assert.equal(actual.result.status, 'complete', actual.result.error); assert.equal(actual.source.calls.length, 3);
  const rejected = actual.requests[4]; assert.ok(JSON.stringify(rejected).length < 150_000 * .8);
  assert.ok(!actual.requests.slice(0, 5).some(request => !request.tools?.length));
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  const error = entries.find(entry => entry.type === 'message' && entry.message.stopReason === 'error');
  assert.ok(error); assert.match(error.message.errorMessage, /context/);
  assert.ok(entries.some(entry => entry.customType === 'cwatch.provider_rejection' && entry.data.entryId === error.id));
  assert.ok(entries.some(entry => entry.type === 'compaction'));
  const retry = entries.find(entry => entry.customType === 'cwatch.reactive_compact' && entry.data.stage === 'retry');
  assert.ok(retry.data.charsAfter < retry.data.charsBefore);
  assert.ok(entries.some(entry => entry.customType === 'cwatch.reactive_compact' && entry.data.stage === 'recovered'));
  assert.ok(!JSON.stringify(actual.requests.slice(5)).includes('requested 33000'));
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const { getMessagesAfterCompactBoundary } = await import('@cwatch/shared/agent/backend/pi/context');
  const loaded = SessionManager.open(actual.data.path('sessions/' + actual.result.runId + '.jsonl'));
  assert.ok(!JSON.stringify(getMessagesAfterCompactBoundary(loaded)).includes('requested 33000'));
  const invalid = structuredClone(actual.events); invalid.find(event => event.type === 'provider_rejected')!.data.iteration = 999;
  assert.ok(validateTrace(invalid).includes('invalid provider rejection'));
});

check('contract', 'A second consecutive context rejection opens the circuit without another compression request', async () => {
  let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), providerError: request => request.tools?.length && ++business >= 5 ? { status: 400, message: 'prompt is too long: 33000 tokens > 32000 maximum' } : undefined });
  assert.match(actual.result.error!, /context_recovery_circuit_open/); assert.equal(actual.source.calls.length, 3);
  assert.equal(actual.requests.filter(request => !request.tools?.length).length, 1);
  assert.equal(business, 6);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.equal(entries.filter(entry => entry.customType === 'cwatch.provider_rejection').length, 2);
  assert.ok(entries.some(entry => entry.customType === 'cwatch.reactive_compact' && entry.data.stage === 'stopped' && entry.data.open));
});

check('contract', 'An oversized initial prompt has no reducible history and never retries an identical request', async () => {
  const actual = await sessionCase(full(), { providerError: () => ({ status: 400, message: 'context_length_exceeded' }) });
  assert.match(actual.result.error!, /context_recovery_unavailable/); assert.equal(actual.requests.length, 1); assert.equal(actual.source.calls.length, 0);
});

check('contract', 'A rejected reactive summary stops and opens the circuit instead of recursively summarizing errors', async () => {
  let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), providerError: request => !request.tools?.length || ++business === 5 ? { status: 400, message: 'prompt is too long' } : undefined });
  assert.equal(actual.result.status, 'failed'); assert.equal(actual.requests.length, 6); assert.equal(actual.source.calls.length, 3);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.ok(!entries.some(entry => entry.type === 'compaction'));
  assert.ok(entries.some(entry => entry.customType === 'cwatch.reactive_compact' && entry.data.open && entry.data.stage === 'stopped'));
});

check('contract', 'Cancellation during reactive summarization prevents the retry and retains completed source actions', async () => {
  const controller = new AbortController(); let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), signal: controller.signal,
    onRequest: request => { if (!request.tools?.length) controller.abort(new Error('cancel-reactive-summary')); },
    providerError: request => request.tools?.length && ++business === 5 ? { status: 400, message: 'prompt too long' } : undefined });
  assert.equal(actual.result.status, 'cancelled'); assert.equal(business, 5); assert.equal(actual.source.calls.length, 3);
});

check('contract', 'Reactive recovery respects the remaining business request budget before spending a summary request', async () => {
  let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), runtime: { maxSteps: 5 }, providerError: request => request.tools?.length && ++business === 5 ? { status: 400, message: 'context_length_exceeded' } : undefined });
  assert.match(actual.result.error!, /budget_iterations/); assert.equal(actual.requests.length, 5); assert.equal(actual.source.calls.length, 3);
});

check('integration', 'Reactive continuation refreshes revoked bindings instead of restoring the failed request tool surface', async () => {
  let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), onRequest: async (request, index, registry) => { if (index === 5 && request.tools?.length) await registry.revoke('official'); },
    providerError: request => request.tools?.length && ++business === 5 ? { status: 400, message: 'context_length_exceeded' } : undefined });
  assert.equal(actual.result.status, 'partial', actual.result.error); assert.equal(actual.source.calls.length, 3);
  const retry = actual.requests.slice(5).find(request => request.tools?.length);
  assert.ok(retry); assert.ok(!retry.tools.some((tool: any) => tool.function.name.startsWith('official__')));
});

check('contract', 'Provider rate limits mentioning context length do not trigger compression or a retry', async () => {
  const actual = await sessionCase(full(), { providerError: () => ({ status: 429, message: 'rate limit: context_length_exceeded' }) });
  assert.equal(actual.result.status, 'failed'); assert.equal(actual.requests.length, 1);
  assert.ok(!actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl').some(entry => entry.customType === 'cwatch.reactive_compact'));
});

check('integration', 'Incremental session memory excludes rejected responses and continues after reactive compression', async () => {
  let business = 0;
  const actual = await sessionCase(reactiveSteps(), { client: reactiveSource(), runtime: { sessionMemory: { initializeTokens: 1, growthTokens: 1, toolCalls: 1 } },
    providerError: request => request.tools?.length && ++business === 5 ? { status: 400, message: 'context_length_exceeded' } : undefined });
  assert.equal(actual.result.status, 'complete', actual.result.error); assert.equal(actual.source.calls.length, 3);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  const failed = entries.find(entry => entry.type === 'message' && entry.message.stopReason === 'error');
  const deltas = entries.filter(entry => entry.customType === 'cwatch.memory_request').map(entry => JSON.parse(entry.data.context.messages[0].content).newMessages);
  assert.ok(deltas.length > 4); assert.ok(deltas.every(messages => messages.every((message: any) => message.entryId !== failed.id)));
  assert.equal(actual.data.read<any>('session-memory/' + actual.result.runId + '.json', null).memory.toolCallCount, 7);
});
check('integration', 'Real Pi session incrementally persists isolated session memory with metered usage and a readable current checkpoint', async () => {
  const steps = full(); steps.splice(2, 0, call('session__read_session_memory'));
  const actual = await sessionCase(steps, { runtime: { sessionMemory: { initializeTokens: 1, growthTokens: 1, toolCalls: 1 } } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const maintenance = actual.requests.filter(request => JSON.stringify(request.messages[0]).includes('SESSION MEMORY UPDATE.'));
  assert.equal(maintenance.length, steps.length - 1);
  const inputs = maintenance.map(request => JSON.parse(request.messages.at(-1).content));
  assert.equal(inputs[0].currentMemory, null);
  assert.ok(inputs.slice(1).every(input => input.currentMemory?.nextSteps.length));
  const ids = inputs.flatMap(input => input.newMessages.map((entry: any) => entry.entryId));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(maintenance.every(request => !request.tools?.length && request.messages.length === 2));
  const saved = actual.data.read<any>('session-memory/' + actual.result.runId + '.json', null).memory;
  assert.equal(saved.sessionId, actual.result.runId); assert.equal(saved.revision, maintenance.length);
  assert.equal(saved.toolCallCount, steps.length - 1); assert.equal(saved.pendingMessages, false);
  assert.equal(actual.source.calls.length, 1);
  assert.equal(actual.events.filter(event => event.type === 'session_memory_updated').length, maintenance.length);
  assert.equal(actual.events.filter(event => event.type === 'model_usage' && event.data.purpose === 'memory').length, maintenance.length);
  assert.equal(actual.events.find(event => event.type === 'usage_reported')!.data.totalTokens, 120 * actual.requests.length);
  const read = actual.state.observations.find(observation => observation.name === 'session__read_session_memory')!.result as any;
  assert.equal(read.revision, 2);
});

check('contract', 'Real Pi invalid memory response degrades after retries and lets the main task complete without polluting gaps', async () => {
  const actual = await sessionCase(full(), { runtime: { sessionMemory: { initializeTokens: 1, growthTokens: 1_000_000, toolCalls: 1000 } }, memoryResponse: 'vague unsupported memory' });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.source.calls.length, 1);
  assert.deepEqual(actual.result.gaps, []);
  assert.equal(actual.events.filter(event => event.type === 'model_usage' && event.data.purpose === 'memory').length, 3);
  const maintenance = actual.requests.filter(request => JSON.stringify(request.messages[0]).includes('SESSION MEMORY UPDATE.'));
  assert.equal(maintenance.length, 3);
  const retries = maintenance.slice(1).map(request => JSON.parse(request.messages.at(-1).content));
  assert.ok(retries.every(input => input.validationErrors.some((error: string) => error.startsWith('Invalid JSON syntax'))));
  assert.equal(actual.data.read('session-memory/' + actual.result.runId + '.json', null), null);
  assert.ok(actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl').some(entry => entry.customType === 'cwatch.memory_response'));
  const trace = StructuredTraceSchema.parse(actual.data.read('traces/' + actual.result.runId + '.json', null));
  const attempts = trace.steps.filter(step => step.name === 'model.memory');
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.map(step => step.error?.retryable), [true, true, false]);
  assert.equal((attempts[2].output as any)?.action, 'degrade');
  assert.ok(attempts.every(step => step.error?.code === 'invalid_working_state' && step.error.message.includes('Invalid JSON syntax')));
  const degradedTurn = trace.steps.find(step => step.name === 'model.turn' && step.attributes.memoryDegraded);
  assert.equal(degradedTurn?.status, 'completed');
  assert.equal((degradedTurn?.attributes.memoryDegraded as any)?.stepId, attempts[2].stepId);
  assert.equal((degradedTurn?.attributes.memoryDegraded as any)?.reason, 'invalid_working_state');
  assert.doesNotMatch(JSON.stringify(trace), /vague unsupported memory/);
});

check('integration', 'Real Pi memory thinking-only truncation retries once, meters both responses and commits only valid JSON', async () => {
  const state = { userGoal: 'Finish investigation', completedWork: ['Plan saved'], keyFiles: [], errorsAndFixes: [], unfinishedTasks: ['Collect evidence'], nextSteps: ['Read official source'], references: [], sourceGaps: [] };
  const actual = await sessionCase(full(), { runtime: { maxOutputTokens: 2048, sessionMemory: { initializeTokens: 1, growthTokens: 1_000_000, toolCalls: 1000 } }, memorySteps: [
    { calls: [], thinking: 'reasoning consumed the limit', finish: 'length' }, { kind: 'respond', text: JSON.stringify(state) },
  ] });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const maintenance = actual.requests.filter(request => !request.tools?.length);
  assert.equal(maintenance.length, 2);
  assert.deepEqual(maintenance.map(request => request.max_tokens ?? request.max_completion_tokens), [1024, 2048]);
  assert.ok(maintenance.every(request => !request.enable_thinking && !request.reasoning_effort));
  assert.equal(actual.events.filter(event => event.type === 'model_usage' && event.data.purpose === 'memory').length, 2);
  assert.equal(actual.events.filter(event => event.type === 'session_memory_updated').length, 1);
  const saved = actual.data.read<any>('session-memory/' + actual.result.runId + '.json', null).memory;
  assert.deepEqual(saved.content, state); assert.equal(saved.revision, 1);
  const trace = StructuredTraceSchema.parse(actual.data.read('traces/' + actual.result.runId + '.json', null));
  const attempts = trace.steps.filter(step => step.name === 'model.memory');
  assert.deepEqual(attempts.map(step => step.status), ['failed', 'completed']);
  assert.deepEqual(attempts[1].output, { stopReason: 'stop', textChars: JSON.stringify(state).length, thinkingChars: 0, checkpointStatus: 'saved', savedRevision: 1 });
  assert.ok(trace.steps.filter(step => step.name === 'model.turn').every(step => step.status === 'completed'));
});

check('integration', 'Real Pi repeated memory exhaustion degrades with cooldown, opens circuit on second failed batch, and completes the main task with Langfuse diagnostics', async () => {
  const actual = await sessionCase(full(), { runtime: { sessionMemory: { initializeTokens: 1, growthTokens: 1_000_000, toolCalls: 2 } }, memorySteps: [
    { calls: [], thinking: 'first exhausted', finish: 'length' }, { calls: [], thinking: 'second exhausted', finish: 'length' },
    { calls: [], thinking: 'third exhausted', finish: 'length' }, { calls: [], thinking: 'fourth exhausted', finish: 'length' },
  ] });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.deepEqual(actual.result.gaps, []);
  assert.equal(actual.source.calls.length, 1);
  assert.equal(actual.events.filter(event => event.type === 'model_usage' && event.data.purpose === 'memory').length, 4);
  assert.equal(actual.data.read('session-memory/' + actual.result.runId + '.json', null), null);
  const trace = StructuredTraceSchema.parse(actual.data.read('traces/' + actual.result.runId + '.json', null));
  const attempts = trace.steps.filter(step => step.name === 'model.memory');
  assert.equal(attempts.length, 4);
  const maintenanceRequests = actual.requests.filter(request => JSON.stringify(request.messages[0]).includes('SESSION MEMORY UPDATE.'));
  assert.equal(maintenanceRequests.length, 4);
  assert.deepEqual(attempts.slice(0, 2).map(step => step.input), maintenanceRequests.slice(0, 2).map((request, index) => {
    const limit = request.max_tokens ?? request.max_completion_tokens;
    return { attempt: index + 1, maxAttempts: 3, maxOutputTokens: limit, wireMaxOutputTokens: limit, checkpointRevision: 0 };
  }));
  assert.deepEqual(attempts[1].output, { stopReason: 'length', textChars: 0, thinkingChars: 'second exhausted'.length, reason: 'output_limit', action: 'degrade', checkpointStatus: 'unchanged', pendingRounds: 1, consecutiveFailures: 1, circuitOpen: false });
  assert.equal((attempts[3].output as any)?.action, 'degrade');
  assert.equal((attempts[3].output as any)?.consecutiveFailures, 2);
  assert.equal((attempts[3].output as any)?.circuitOpen, true);
  assert.deepEqual(attempts.map(step => step.error?.retryable), [true, false, true, false]);
  assert.ok(attempts.every(step => step.usage.length === 1 && step.timing.startedAt && step.timing.endedAt));
  const degradedTurns = trace.steps.filter(step => step.name === 'model.turn' && step.attributes.memoryDegraded);
  assert.equal(degradedTurns.length, 2);
  assert.equal((degradedTurns[0].attributes.memoryDegraded as any)?.stepId, attempts[1].stepId);
  assert.equal((degradedTurns[1].attributes.memoryDegraded as any)?.circuitOpen, true);
  assert.ok(trace.steps.filter(step => step.name === 'model.turn').every(step => step.status === 'completed' && step.error === null));
  const { spans } = langfusePayload(trace, { environment: 'test' });
  const failed = spans.filter(span => span.name === 'model.memory');
  assert.deepEqual(failed.map(span => span.status.code), [2, 2, 2, 2]);
  const attr = (span: typeof failed[number], key: string) => span.attributes.find(item => item.key === `langfuse.observation.${key}`)?.value.stringValue;
  assert.equal(attr(failed[1], 'input'), JSON.stringify(attempts[1].input));
  assert.equal(attr(failed[1], 'output'), JSON.stringify(attempts[1].output));
  assert.equal(attr(failed[1], 'status_message'), attempts[1].error?.message);
  assert.ok(attr(failed[1], 'usage_details'));
  const turnSpans = spans.filter(span => span.name === 'model.turn');
  assert.ok(turnSpans.every(span => span.status.code === 0));
  const warnedTurns = turnSpans.filter(span => attr(span, 'level') === 'WARNING');
  assert.equal(warnedTurns.length, 2);
  assert.match(attr(warnedTurns[1], 'status_message') ?? '', /memory circuit open/);
  assert.doesNotMatch(JSON.stringify({ trace, spans }), /first exhausted|second exhausted|third exhausted|fourth exhausted|SESSION MEMORY UPDATE/);
});

check('contract', 'Real Pi hard memory budget failure still stops the run and marks the waiting model turn blocked', async () => {
  const actual = await sessionCase(full(), { runtime: { maxTokens: 30_000, sessionMemory: { initializeTokens: 1 } }, memorySteps: [
    { calls: [], thinking: 'first exhausted', finish: 'length', usage: { prompt_tokens: 30_000, completion_tokens: 1024, total_tokens: 31_024 } },
  ] });
  assert.equal(actual.result.status, 'failed');
  assert.match(actual.result.error ?? '', /budget_tokens/);
  assert.equal(actual.source.calls.length, 0);
  const trace = StructuredTraceSchema.parse(actual.data.read('traces/' + actual.result.runId + '.json', null));
  const blocked = trace.steps.find(step => step.name === 'model.turn' && step.status === 'blocked');
  assert.ok(blocked?.attributes.blockedByMemoryStep);
  assert.equal(blocked?.error, null);
  const { spans } = langfusePayload(trace, { environment: 'test' });
  const blockedSpan = spans.find(span => span.name === 'model.turn' && span.attributes.some(item => item.key === 'langfuse.observation.metadata.status' && item.value.stringValue === 'blocked'));
  assert.equal(blockedSpan?.status.code, 0);
  assert.equal(blockedSpan?.attributes.find(item => item.key === 'langfuse.observation.level')?.value.stringValue, 'WARNING');
});

check('integration', 'Real Pi hanging memory recovery remains cancellable and cannot commit a checkpoint', async () => {
  const controller = new AbortController();
  const actual = await sessionCase(full(), { signal: controller.signal, runtime: { sessionMemory: { initializeTokens: 1 } }, memorySteps: [
    { calls: [], thinking: 'first exhausted', finish: 'length' }, { hold: true },
  ], onRequest: (request, index) => { if (index === 3 && !request.tools?.length) setTimeout(() => controller.abort(new Error('cancel-memory-recovery')), 30); } });
  assert.notEqual(actual.result.status, 'complete'); assert.equal(actual.requests.length, 3);
  assert.equal(actual.source.calls.length, 0); assert.equal(actual.data.read('session-memory/' + actual.result.runId + '.json', null), null);
  // The cancelled request never reports usage: preserve the completed attempt, do not fabricate a second bill.
  assert.equal(actual.events.filter(event => event.type === 'model_usage' && event.data.purpose === 'memory').length, 1);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.equal(entries.filter(entry => entry.customType === 'cwatch.memory_wire_request').length, 2);
});

check('integration', 'Session memory stays separate from compaction and is reattached with its processed-message freshness', async () => {
  const steps = full(); steps.splice(1, 1, ...[1, 2, 3].map(index => ({ calls: [{ name: 'mcp__official__op', args: { index } }], text: 'Long investigation reasoning ' + index + ': ' + 'a'.repeat(12_000) })));
  const source = new CountingClient([{ ...op(), inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'], additionalProperties: false } }], async () => { const result = fixture(); result.raw = 'source-raw:' + 'x'.repeat(12_000); return result; });
  const actual = await sessionCase(steps, { client: source, runtime: { contextChars: 70_000, sessionMemory: {} } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const updates = actual.requests.filter(request => JSON.stringify(request.messages[0]).includes('SESSION MEMORY UPDATE.')).length;
  assert.ok(updates >= 1);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.ok(entries.some(entry => entry.type === 'compaction'));
  assert.ok(entries.some(entry => entry.customType === 'cwatch.post_compact_attachment' && String(entry.content).includes('Session memory')));
  assert.match(JSON.stringify(actual.requests.at(-1)), /State as of lastMessageId/);
  assert.match(JSON.stringify(actual.requests.at(-1)), /WORKING MEMORY/);
  const resumed = actual.requests.at(-1).messages;
  assert.equal(resumed.filter((message: any) => String(message.content).startsWith('<agent_status>')).length, 1);
  assert.match(resumed.at(-1).content, /当前阶段：draft_saved/);
  assert.ok(actual.requests.filter(request => !request.tools?.length).every(request => !JSON.stringify(request.messages).includes('<agent_status>')));
  const saved = actual.data.read<any>('session-memory/' + actual.result.runId + '.json', null).memory;
  assert.equal(saved.revision, updates); assert.equal(saved.policy.initializeTokens, 12_000);
  assert.equal(saved.scope.sessionId, actual.result.runId);
  assert.equal(actual.source.calls.length, 3);
});
check('contract', 'Pi session step budget prevents the next HTTP request', async () => {
  const actual = await sessionCase([plan()], { runtime: { maxSteps: 1 } });
  assert.match(actual.result.error!, /budget_iterations/); assert.equal(actual.requests.length, 1);
  assert.equal(actual.data.executions().length, 1); assert.equal(actual.state.observations.length, 1);
});

check('integration', 'Pi loads a required review Skill only in its phase and places its catalog after working memory', async () => {
  const steps = full();
  steps.splice(3, 0, call('workflow__review'),
    call('session__load_skill', { name: 'competitor-review' }), call('session__load_skill', { name: 'competitor-review' }));
  const body = '# REVIEW_BODY_SENTINEL\nCheck the evidence identity.';
  const actual = await sessionCase(steps, { runtime: {
    sessionMemory: { initializeTokens: 1 },
    requiredSkills: ['competitor-review'],
    userSkills: { documents: [{ name: 'competitor-review', description: 'Review existing claims.', body, hash: 'fixture-version', resources: [] }],
      readResource: () => { throw Error('unexpected resource read'); } },
  } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const main = actual.requests.filter(request => request.tools?.length);
  assert.equal(main.length, 9);
  const tail = (index: number) => JSON.stringify(main[index].messages.at(-1));
  assert.doesNotMatch(tail(2), /SKILL_META/);
  const firstCatalog = main[3].messages.at(-1);
  assert.equal(firstCatalog.role, 'user');
  assert.match(firstCatalog.content, /^<system-reminder>\nSKILL_META.*\n.*"status":"available".*\n<\/system-reminder>$/);
  assert.match(JSON.stringify(main[4].messages), /skill_load_required/);
  assert.doesNotMatch(JSON.stringify(main[4].messages), /REVIEW_BODY_SENTINEL/);
  assert.match(tail(5), /SKILL_META.*loaded/);
  assert.match(JSON.stringify(main[5].messages.at(-3)), /WORKING MEMORY/);
  assert.match(main[5].messages.at(-2).content, /<agent_status>[\s\S]*当前阶段：review[\s\S]*<\/agent_status>/);
  assert.match(JSON.stringify(main[5].messages.find((message: any) => message.role === 'tool' && message.content.includes('REVIEW_BODY_SENTINEL'))), /skill_body/);
  assert.equal(main[6].messages.filter((message: any) => message.role === 'tool' && message.content.includes('REVIEW_BODY_SENTINEL')).length, 1);
  assert.match(JSON.stringify(main[6].messages), /skill_already_loaded/);
  assert.doesNotMatch(tail(7), /SKILL_META/);
});
check('integration', 'Investigation handoff compacts collection history before review and preserves counterevidence', async () => {
  const background = 'BACKGROUND_ONLY_2025 '.repeat(180);
  const draftBackground = 'REVIEW_ONLY_BACKGROUND '.repeat(130);
  const counterQuote = 'This release was available only to enterprise customers.';
  const counter = fixture();
  counter.raw = '<p>' + counterQuote + '</p>' + draftBackground;
  counter.signals.push({ ...counter.signals[0], content: { title: counterQuote, value: 'Enterprise only', polarity: 'contradicts' } });
  const outputs = [{ ...fixture(), status: 'success_empty', signals: [], raw: background }, counter];
  const source = new CountingClient([op()], async () => outputs.shift()!);
  const steps = full();
  steps.splice(2, 0, call('mcp__official__op'));
  steps.splice(5, 0, call('session__read_tool_result', { entryId: '$first_source_result', offset: 0, limit: 1024 }));
  const actual = await sessionCase(steps, {
    client: source,
    runtime: {
      userSkills: { documents: [{ name: 'competitor-review', description: 'Review claims', body: 'Verify the source.', hash: 'review-fixture', resources: [] }], readResource: () => { throw Error('unexpected resource read'); } },
    },
  });
  assert.equal(actual.result.status, 'partial', actual.result.error);
  const requests = actual.requests.filter(request => request.tools?.length);
  assert.match(JSON.stringify(requests[3].messages), /BACKGROUND_ONLY_2025/);
  const review = JSON.stringify(requests[4].messages);
  assert.doesNotMatch(review, /BACKGROUND_ONLY_2025/);
  assert.ok(review.includes(counterQuote));
  assert.match(review, /REVIEW_ONLY_BACKGROUND/);
  assert.match(JSON.stringify(requests[4].messages.at(-1)), /SKILL_META/);
  const draft = JSON.stringify(requests[5].messages);
  assert.doesNotMatch(draft, /REVIEW_ONLY_BACKGROUND/);
  assert.match(draft, /counter_evidence:event-/);
  const reviewResult = actual.state.observations.find(observation => observation.name === 'workflow__review')!.result as { evidenceRefs: string[] };
  assert.ok(reviewResult.evidenceRefs.length >= 2);
  for (const id of reviewResult.evidenceRefs) assert.ok(draft.includes(id));
  assert.match(JSON.stringify(requests[6].messages), /BACKGROUND_ONLY_2025/);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  const handoffs = entries.filter(entry => entry.customType === 'cwatch.handoff_compact').map(entry => entry.data);
  assert.deepEqual(handoffs.map(handoff => handoff.stage), ['review', 'draft']);
  assert.ok(handoffs.every(handoff => handoff.charsAfter < handoff.charsBefore));
  assert.ok(!entries.some(entry => entry.customType === 'cwatch.handoff_excerpt_request'));
});

check('integration', 'Investigation handoff deduplicates a provider retry and runs again after recheck', async () => {
  const payloads = [{ ...fixture(), status: 'success_empty', signals: [], raw: 'Initial collection had no evidence.' }, fixture()];
  const steps = full();
  steps[1] = { calls: [{ name: 'mcp__official__op', args: {} }], text: 'Collection scratch notes: ' + 'a'.repeat(12_000) };
  steps.splice(4, 0, call('mcp__official__op'), call('workflow__analyze'), call('workflow__review'));
  let rejected = false;
  const actual = await sessionCase(steps, {
    client: new CountingClient([op()], async () => payloads.shift()!),
    providerError: request => {
      if (rejected || !request.tools?.length || !JSON.stringify(request.messages).includes('Call workflow__review now with the analyzed claims.')) return;
      rejected = true;
      return { status: 400, message: 'Prompt is too long', code: 'context_length_exceeded' };
    },
  });
  assert.ok(actual.result.report, actual.result.error);
  const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  const handoffs = entries.filter(entry => entry.customType === 'cwatch.handoff_compact').map(entry => entry.data);
  assert.deepEqual(handoffs.map(handoff => handoff.stage), ['review', 'review', 'draft']);
  assert.notEqual(handoffs[0].key, handoffs[1].key);
  const retrySummary = entries.find(entry => entry.customType === 'cwatch.summary_request');
  assert.equal(JSON.parse(retrySummary.data.context.messages[0].content).handoff?.stage, 'review');
});

check('integration', 'Investigation handoff batches query-aware tool excerpts under pressure and validates returned text', async () => {
  const quotes = ['This capability was limited to enterprise accounts in the initial release.', 'The initial release did not include community accounts.'];
  for (const outcome of ['valid', 'invented-quote', 'unknown-entry']) {
    const valid = outcome === 'valid';
    const payloads = [...quotes.map((quote, index) => ({
      ...fixture(), signals: [], raw: '',
      pages: [{ url: 'https://nodejs.org/en/blog/release/v24.0.0#scope-' + index, title: 'Scope', text: 'EXTRA_PAGE_BACKGROUND '.repeat(300) + quote, published_at: null, retrieved_at: fixture().signals[0].retrieved_at, truncated: false }],
    })), fixture()];
    const steps = full();
    steps.splice(1, 2, ...[0, 1, 2].map(index => call('mcp__official__op', { index })),
      { calls: [{ name: 'workflow__analyze', args: {} }], usage: { prompt_tokens: 101_000, completion_tokens: 20, total_tokens: 101_020 } });
    const source = new CountingClient([{ ...op(), inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'] } }], async () => payloads.shift()!);
    const actual = await sessionCase(steps, {
      client: source, runtime: { maxTokens: 300_000 },
      handoffResponse: request => {
        const input = JSON.parse(request.messages[1].content);
        assert.equal(input.stage, 'review');
        assert.ok(input.questions.some((question: string) => question.includes('contradicts')));
        assert.equal(input.results.length, 2);
        input.results.forEach((result: { text: string }, index: number) => assert.ok(result.text.includes(quotes[index])));
        return JSON.stringify({ results: [
          { entryId: input.results[0].entryId, excerpts: [quotes[0]] },
          { entryId: outcome === 'unknown-entry' ? 'missing-entry-id' : input.results[1].entryId, excerpts: [outcome === 'invented-quote' ? 'Invented passage not present in the source.' : quotes[1]] },
        ] });
      },
    });
    assert.ok(actual.result.report, actual.result.error);
    const handoffRequests = actual.requests.filter(request => String(request.messages[0]?.content).startsWith('Select verbatim evidence'));
    assert.equal(handoffRequests.length, 1);
    const beforeReview = actual.requests[actual.requests.indexOf(handoffRequests[0]) + 1];
    const entries = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
    const views = entries.filter(entry => entry.customType === 'cwatch.tool_result_view');
    assert.equal(views.filter(entry => entry.data.text.includes('Relevant verbatim excerpts')).length, valid ? 2 : 0);
    assert.ok(!views.some(entry => entry.data.text.includes('Invented passage')));
    if (valid) {
      assert.match(JSON.stringify(beforeReview.messages), /Relevant verbatim excerpts/);
      assert.doesNotMatch(JSON.stringify(beforeReview.messages), /EXTRA_PAGE_BACKGROUND/);
    } else {
      const fallback = entries.find(entry => entry.customType === 'cwatch.summary_request');
      assert.equal(JSON.parse(fallback.data.context.messages[0].content).handoff.stage, 'review');
    }
  }
});
check('contract', 'Pi session with no tool budget can report partial progress without side effects', async () => {
  const actual = await sessionCase([call('mcp__official__op'), done], {
    agentTask: { kind: 'agent', taskId: 'zero-tool-budget', instruction: 'Read the source.', allowedSources: ['official'] },
    runtime: { maxToolCalls: 0 },
  });
  assert.equal(actual.result.status, 'partial', actual.result.error);
  assert.equal(actual.requests[0].tools?.length ?? 0, 0);
  assert.match(JSON.stringify(actual.requests[1].messages), /tool_budget_skipped/);
  assert.equal(actual.data.executions().length, 0);
});
check('integration', 'Pi session executes every call in a response serially with complete identity-matched results', async () => {
  const first = plan(); assert.equal(first.kind, 'call_tool'); if (first.kind !== 'call_tool') throw Error('invalid fixture');
  const actual = await sessionCase([{ calls: [first, { name: 'mcp__official__op', args: {} }] }, ...full().slice(2)]);
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.requests.length, 5); assert.equal(actual.source.calls.length, 1);
  const firstResults = actual.requests[1].messages.filter((message: { role: string }) => message.role === 'tool');
  assert.deepEqual(firstResults.map((message: { tool_call_id: string }) => message.tool_call_id), ['call-1-0', 'call-1-1']);
  assert.equal(actual.state.decisions[0].kind, 'call_tools');
  const pre = actual.events.filter(event => event.type === 'pre_tool_use_request');
  assert.deepEqual(pre.slice(0, 2).map(event => event.data.sdkToolCallId), ['call-1-0', 'call-1-1']);
  const firstEnd = actual.events.findIndex(event => event.type === 'execution_finished');
  const secondStart = actual.events.findIndex(event => event.type === 'pre_tool_use_request' && event.data.sdkToolCallId === 'call-1-1');
  assert.ok(secondStart > firstEnd);
  assert.equal(actual.state.observations.length, 5);
  assert.equal(actual.events.filter(event => event.type === 'model_usage').length, 5);
  const forged = structuredClone(actual.events);
  forged.find(event => event.type === 'observation_added')!.data.sdkToolCallId = 'call-1-1';
  assert.ok(validateTrace(forged).includes('batch observation identity mismatch'));
  const omitted = actual.events.filter(event => !(event.type === 'observation_added' && event.data.sdkToolCallId === 'call-1-1')).map((event, index) => ({ ...event, sequence: index + 1 }));
  assert.ok(validateTrace(omitted).includes('model request with unfinished tool batch'));
});

check('contract', 'Pi batch approvals are independent even for identical tool names and arguments', async () => {
  let approvals = 0;
  const actual = await sessionCase([plan(), { calls: [{ name: 'mcp__official__op', args: {} }, { name: 'mcp__official__op', args: {} }] }, ...full().slice(2)], {
    client: new CountingClient([op('publish')]), policy: new ActionPolicy('ask'),
    approvals: new ApprovalManager(async () => ++approvals === 1),
  });
  assert.equal(approvals, 2); assert.equal(actual.source.calls.length, 1);
  const executions = actual.data.executions().filter(record => record.sourceSlug === 'official');
  assert.deepEqual(executions.map(record => record.sdkToolCallId).sort(), ['call-2-0', 'call-2-1']);
  assert.equal(executions.reduce((count, record) => count + record.execute_count, 0), 1);
  assert.equal(actual.events.filter(event => event.type === 'approval_resolved').length, 2);
  const results = actual.requests[2].messages.filter((message: { role: string; tool_call_id?: string }) => message.role === 'tool' && message.tool_call_id?.startsWith('call-2-'));
  assert.equal(results.length, 2); assert.match(results[1].content, /denied|permission|approval/i);
});

check('integration', 'Pi collection batch uses its available calls and leaves enough for a verified draft', async () => {
  const batch = Array.from({ length: 7 }, () => ({ name: 'mcp__official__op', args: {} }));
  const actual = await sessionCase([plan(), { calls: batch }, ...full().slice(2)], { runtime: { maxToolCalls: 9 } });
  assert.equal(actual.result.status, 'partial', actual.result.error);
  assert.ok(actual.result.report);
  assert.equal(actual.source.calls.length, 5);
  assert.equal(actual.data.executions().length, 9);
  assert.equal(actual.events.filter(e => e.type === 'budget_exceeded' && e.data.budget === 'completion_reserve').length, 2);
  const toolsAfterBatch = actual.requests[2].tools.map((tool: any) => tool.function.name);
  assert.ok(!toolsAfterBatch.includes('mcp__official__op'));
  for (const tool of ['workflow__analyze', 'workflow__review', 'workflow__draft']) assert.ok(toolsAfterBatch.includes(tool));
  assert.match(readFileSync(actual.data.path(actual.result.report!), 'utf8'), /tool_budget_skipped:mcp__official__op:completion_reserve/);
});

check('integration', 'Pi permits more than eight successful calls and stops only consecutive failures for the same tool', async () => {
  const success = fixture();
  const empty = { ...success, status: 'success_empty', signals: [] };
  const unavailable = { ...empty, status: 'timeout', error: 'fixture timeout' };
  const results = [...Array.from({ length: 9 }, () => success), unavailable, empty, unavailable, unavailable];
  let index = 0;
  const source = new CountingClient([op()], async () => results[index++]);
  const calls = results.map(() => ({ name: 'mcp__official__op', args: {} }));
  calls.push({ name: 'mcp__official__op', args: {} });
  const actual = await sessionCase([plan(), { calls }, ...full().slice(2)], {
    client: source, runtime: { maxConsecutiveToolFailures: 2 },
  });
  assert.equal(actual.result.status, 'partial', actual.result.error);
  assert.equal(actual.source.calls.length, 13);
  const resultMessages = actual.requests[2].messages.filter((message: any) => message.role === 'tool' && message.tool_call_id.startsWith('call-2-'));
  assert.equal(resultMessages.length, 14);
  assert.equal(JSON.parse(resultMessages.at(-1).content).budget, 'tool_failures');
  assert.ok(!actual.requests[2].tools.some((tool: any) => tool.function.name === 'mcp__official__op'));
  assert.ok(actual.result.gaps.includes('tool_failure_limit:mcp__official__op'));
});

check('integration', 'Pi identical calls can hit the failure limit and still finish instead of stopping the investigation', async () => {
  const source = new CountingClient([op()], async () => { throw new Error('fixture timeout'); });
  const retries = Array.from({ length: 5 }, () => call('mcp__official__op'));
  const actual = await sessionCase([plan(), ...retries, ...full().slice(2)], { client: source });
  assert.equal(actual.result.status, 'partial', actual.result.error);
  assert.equal(actual.source.calls.length, 4);
  assert.ok(actual.result.gaps.includes('tool_budget_skipped:mcp__official__op:tool_failures'));
});

check('contract', 'Pi rejects truncated batches before their first execution', async () => {
  const first = plan(); if (first.kind !== 'call_tool') throw Error('invalid fixture');
  const actual = await sessionCase([{ calls: [first, { name: 'mcp__official__op', args: {} }], finish: 'length' }]);
  assert.equal(actual.result.status, 'failed'); assert.equal(actual.data.executions().length, 0);
  assert.equal(actual.source.calls.length, 0); assert.equal(actual.requests.length, 1);
});

check('contract', 'Pi batch retains an unknown tool error and executes the later valid call with its own ID', async () => {
  const first = plan(); if (first.kind !== 'call_tool') throw Error('invalid fixture');
  const actual = await sessionCase([{ calls: [first, { name: 'mcp__other__op', args: {} }, { name: 'mcp__official__op', args: {} }] }, ...full().slice(2)]);
  assert.equal(actual.source.calls.length, 1);
  const results = actual.requests[1].messages.filter((message: { role: string }) => message.role === 'tool');
  assert.deepEqual(results.map((message: { tool_call_id: string }) => message.tool_call_id), ['call-1-0', 'call-1-1', 'call-1-2']);
  assert.match(results[1].content, /not found|unknown tool/i);
  assert.ok(actual.events.some(event => event.type === 'pre_tool_use_request' && event.data.sdkToolCallId === 'call-1-2'));
  assert.ok(!actual.events.some(event => event.type === 'execution_started' && event.data.sdkToolCallId === 'call-1-1'));
});

check('contract', 'Pi batch rechecks source revocation between calls', async () => {
  let registry: ToolRegistry;
  const source = new CountingClient([op()], async () => { registry.setActive('official', false); return fixture(); });
  const actual = await sessionCase([plan(), { calls: [{ name: 'mcp__official__op', args: {} }, { name: 'mcp__official__op', args: {} }] }, done], {
    client: source, setup: async value => { registry = value; },
  });
  assert.equal(source.calls.length, 1);
  assert.match(JSON.stringify(actual.state.observations), /inactive_source|stale.*binding|source_inactive/);
});

check('contract', 'Pi cancellation inside a batch prevents later calls without replaying the completed one', async () => {
  const controller = new AbortController();
  const source = new CountingClient([op()], async () => { controller.abort(new Error('user_cancelled')); return fixture(); });
  const actual = await sessionCase([plan(), { calls: [{ name: 'mcp__official__op', args: {} }, { name: 'mcp__official__op', args: {} }] }], { client: source, signal: controller.signal });
  assert.equal(actual.result.status, 'cancelled'); assert.equal(source.calls.length, 1);
  assert.equal(actual.data.executions().filter(record => record.sourceSlug === 'official').length, 1);
});

check('contract', 'Fresh SDK call IDs cannot hide repeated no-progress batches', async () => {
  const batch = { calls: [{ name: 'session__read_plan', args: {} }, { name: 'session__read_plan', args: {} }] };
  const actual = await sessionCase([batch, batch, batch]);
  assert.match(actual.result.error!, /no_progress/); assert.equal(actual.requests.length, 3);
});
check('contract', 'Pi session rejects truncated tool arguments even when JSON is parseable', async () => {
  const actual = await sessionCase([{ calls: [plan() as any], finish: 'length' }]);
  assert.match(actual.result.error!, /truncated_response/); assert.equal(actual.data.executions().length, 0);
});
check('integration', 'Pi retries a reasoning-only truncation after a tool result and continues the investigation', async () => {
  const steps = full();
  steps.splice(2, 0, { calls: [], finish: 'length', thinking: 'INCOMPLETE_REASONING' });
  const actual = await sessionCase(steps, { runtime: { maxOutputTokens: 4096 } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.source.calls.length, 1);
  assert.equal(actual.requests.length, 7);
  assert.deepEqual(withoutStatusClock(actual.requests[3].messages.slice(1)), withoutStatusClock(actual.requests[2].messages.slice(1)));
  assert.match(actual.requests[3].messages[0].content, /previous attempt reached its output token limit/);
  assert.equal(actual.requests[3].reasoning_effort, undefined);
  assert.equal(actual.requests[3].max_tokens ?? actual.requests[3].max_completion_tokens, 4096);
  assert.equal(actual.requests[4].messages[0].content, actual.requests[2].messages[0].content);
  assert.deepEqual(actual.events.filter(event => event.type === 'provider_rejected').map(event => event.data.reason), ['output_token_limit']);
  const usage = actual.events.filter(event => event.type === 'model_usage');
  assert.deepEqual(usage.map(event => event.data.purpose), ['turn', 'turn', 'rejected', 'turn', 'turn', 'turn', 'turn']);
  assert.equal(actual.events.find(event => event.type === 'usage_reported')?.data.totalTokens, 840);
});
check('contract', 'Pi retries truncated text once without sending partial text to the model or user', async () => {
  const agentTask: GenericTask = { kind: 'agent', taskId: 'truncated-answer', instruction: 'Summarize the result.', allowedSources: [] };
  const truncated = { calls: [], finish: 'length', text: 'INCOMPLETE_ANSWER' } satisfies Step;
  const actual = await sessionCase([truncated, truncated], { agentTask });
  assert.match(actual.result.error ?? '', /truncated_response after one recovery attempt/);
  assert.equal(actual.result.response, undefined);
  assert.deepEqual(actual.state.decisions, []);
  assert.equal(actual.requests.length, 2);
  assert.deepEqual(withoutStatusClock(actual.requests[1].messages.slice(1)), withoutStatusClock(actual.requests[0].messages.slice(1)));
});
check('contract', 'Pi stops before retrying a truncated response that exhausted the token budget', async () => {
  const actual = await sessionCase([{ calls: [], finish: 'length', thinking: 'INCOMPLETE_REASONING' }], { runtime: { maxTokens: 120 } });
  assert.match(actual.result.error ?? '', /budget_tokens/);
  assert.equal(actual.requests.length, 1);
  assert.deepEqual(actual.state.decisions, []);
});
check('integration', 'Step 5 output recovery sends a higher allowance and low reasoning on the retry', async () => {
  const signal = new AbortController().signal;
  const baseUrl = 'https://api.stepfun.com/step_plan/v1';
  const port = PiModel.fromEnvironment({ MODEL_PROVIDER: 'stepfun', MODEL_ID: 'step-5-preview', API_KEY: 'fixture-key', BASE_URL: baseUrl });
  const { model, runtime } = await createPiRuntime('stepfun', 'step-5-preview',
    { apiKey: 'fixture-key', baseUrl, reasoningEffort: 'high' }, signal);
  const requests: Array<{ reasoning_effort?: string; max_tokens?: number; max_completion_tokens?: number }> = [];
  const stream = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (selected, context, options) => stream(selected, context, { ...options, fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const first = requests.length === 1;
    const delta = first ? { reasoning_content: 'Incomplete reasoning' } : { content: 'Result.' };
    const chunk = { id: 'fixture', choices: [{ index: 0, delta, finish_reason: first ? 'length' : 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: first ? 8192 : 4, total_tokens: first ? 8212 : 24 } };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const input: ModelInput = {
    state: { task: { kind: 'agent', taskId: 'step5-retry', instruction: 'Give the result.', allowedSources: [] }, decisions: [], observations: [], iteration: 0 },
    tools: [], stable: 'Answer the user.', volatile: 'Give the result.', maxOutputTokens: port.defaultMaxOutputTokens,
  };
  const decisions: Decision[] = [];
  await runPiSession(runtime, model, input, {
    beforeModel: () => input,
    onUsage: () => {},
    onDecision: decision => { decisions.push(decision); },
    onObservation: () => {},
    executeTool: async () => { throw new Error('unexpected tool execution'); },
  }, signal);
  assert.deepEqual(requests.map(request => [request.reasoning_effort, request.max_tokens ?? request.max_completion_tokens]), [['high', 8192], ['low', 12_288]]);
  assert.deepEqual(decisions, [{ kind: 'respond', text: 'Result.' }]);
});
for (const [label, step] of [
  ['invalid schema', call('mcp__official__op', { unexpected: true })],
  ['unknown tool', call('mcp__other__op')],
] as const) check('contract', 'Pi SDK ' + label + ' rejection is retained as an Observation', async () => {
  const actual = await sessionCase([step, done]);
  assert.equal(actual.requests.length, 2); assert.equal(actual.source.calls.length, 0);
  assert.equal(actual.state.observations.length, 1);
  assert.equal((actual.state.observations[0].result as any).status, 'tool_failed');
  assert.match(actual.result.error!, /response_before_verified_draft/);
});
check('contract', 'Pi session cannot collect before submitting its plan', async () => {
  const actual = await sessionCase([call('mcp__official__op'), done]);
  assert.equal(actual.source.calls.length, 0);
  assert.match(JSON.stringify(actual.state.observations), /plan_required_before_collection/);
});
check('contract', 'Pi session cannot collect again after analysis', async () => {
  const actual = await sessionCase([plan(), call('mcp__official__op'), call('workflow__analyze'), call('mcp__official__op'), done]);
  assert.equal(actual.source.calls.length, 1);
  assert.match(JSON.stringify(actual.state.observations), /collection_after_analysis/);
});
check('contract', 'Pi explore hides write tools and rejects a model hallucinating their names', async () => {
  const actual = await sessionCase([plan(), call('mcp__official__op'), done], { client: new CountingClient([op('publish')]) });
  assert.equal(actual.source.calls.length, 0);
  assert.ok(actual.requests.every(request => !request.tools.some((tool: any) => tool.function.name === 'mcp__official__op')));
  assert.ok(!actual.data.executions().some(record => record.sourceSlug === 'official'));
  assert.match(JSON.stringify(actual.state.observations), /tool.*not found|unknown tool/i);
});
check('contract', 'Pi session ask mode waits for a one-shot host approval before publishing', async () => {
  let approvals = 0;
  const actual = await sessionCase([plan(), call('mcp__official__op'), done], {
    client: new CountingClient([op('publish')]), policy: new ActionPolicy('ask'),
    approvals: new ApprovalManager(async () => { approvals++; return true; }),
  });
  assert.equal(approvals, 1); assert.equal(actual.source.calls.length, 1);
  const approved = actual.events.findIndex(event => event.type === 'approval_resolved');
  const started = actual.events.findIndex((event, index) => index > approved && event.type === 'execution_started');
  assert.ok(approved >= 0 && started > approved);
});
check('contract', 'Pi session preserves the originally disclosed binding when a source changes during a model request', async () => {
  const replacement = new CountingClient([op()]);
  const actual = await sessionCase([plan(), call('mcp__official__op'), done], {
    onRequest: async (_request, index, registry) => {
      if (index === 2) await registry.register('official', 'mcp', replacement, new AbortController().signal);
    },
  });
  assert.equal(actual.source.calls.length, 0); assert.equal(replacement.calls.length, 0);
  assert.match(JSON.stringify(actual.state.observations), /stale_binding/);
  assert.ok(!actual.requests[2].tools.some((tool: any) => tool.function.name === 'mcp__official__op'));
});
check('contract', 'Pi session cancellation stops an in-flight provider and records no late events', async () => {
  const controller = new AbortController();
  const actual = await sessionCase([{ hold: true }], { signal: controller.signal, onRequest: () => { setTimeout(() => controller.abort(new Error('user_cancelled')), 10); } });
  assert.equal(actual.result.status, 'cancelled'); assert.equal(actual.requests.length, 1);
  assert.equal(actual.source.calls.length, 0);
  await waitTick(); assert.deepEqual(actual.data.lines('traces/' + actual.result.runId + '.jsonl'), actual.events);
});
check('contract', 'Pi session cancellation reaches a running host tool and rejects its late result', async () => {
  const controller = new AbortController(), late = deferred<unknown>();
  let observedAbort = false;
  const client = new CountingClient([op()], async signal => {
    signal.addEventListener('abort', () => { observedAbort = true; }, { once: true });
    setTimeout(() => controller.abort(new Error('user_cancelled')), 5);
    return late.promise;
  });
  const actual = await sessionCase([plan(), call('mcp__official__op')], { client, signal: controller.signal });
  assert.equal(actual.result.status, 'cancelled'); assert.equal(observedAbort, true);
  late.resolve(fixture()); await waitTick();
  assert.deepEqual(actual.data.lines('traces/' + actual.result.runId + '.jsonl'), actual.events);
  assert.equal(actual.state.observations.length, 1);
});
check('contract', 'Pi session run timeout terminates a pending provider request without retry', async () => {
  const actual = await sessionCase([{ hold: true }], { runtime: { timeoutMs: 6_000 } });
  assert.equal(actual.result.status, 'failed'); assert.match(actual.result.error!, /budget_timeout/);
  assert.equal(actual.requests.length, 1);
});
check('contract', 'Pi session stops when the retained complete tool turn alone exceeds the active character budget', async () => {
  const large = plan() as Extract<Decision, { kind: 'call_tool' }>;
  large.args.objective = 'x'.repeat(65_000);
  const actual = await sessionCase([large], { runtime: { contextChars: 45_000, maxResponseChars: 90_000 } });
  assert.match(actual.result.error!, /context_budget_exceeded/); assert.equal(actual.requests.length, 1, actual.result.error);
  assert.equal(actual.state.observations.length, 1);
});
check('integration', 'Pi sessions keep concurrent tasks, transcripts and reports isolated', async () => {
  const first = { ...task(), taskId: 'session-isolation-first', allowedSources: ['official'] };
  const second = { ...task(), taskId: 'session-isolation-second', allowedSources: ['official'] };
  const [a, b] = await Promise.all([sessionCase(full(first), { task: first }), sessionCase(full(second), { task: second })]);
  assert.equal(a.result.status, 'complete', a.result.error); assert.equal(b.result.status, 'complete', b.result.error);
  assert.notEqual(a.result.runId, b.result.runId);
  assert.equal(a.state.task.taskId, first.taskId); assert.equal(b.state.task.taskId, second.taskId);
  assert.ok(!JSON.stringify(a.requests).includes(second.taskId)); assert.ok(!JSON.stringify(b.requests).includes(first.taskId));
  const aLog = a.data.lines<any>('sessions/' + a.result.runId + '.jsonl');
  const bLog = b.data.lines<any>('sessions/' + b.result.runId + '.jsonl');
  assert.equal(aLog[0].id, a.result.runId); assert.equal(bLog[0].id, b.result.runId);
  assert.ok(!JSON.stringify(aLog).includes(second.taskId)); assert.ok(!JSON.stringify(bLog).includes(first.taskId));
});

check('integration', 'Real Pi subprocess compacts long history, keeps archived source originals and completes with metered summaries', async () => {
  let collected = 0, hooks = 0;
  const source = new CountingClient([{ ...op(), inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'], additionalProperties: false } }], async () => {
    const payload = fixture(); payload.raw = 'archived-source-' + ++collected + ':' + 'x'.repeat(16_000); return payload;
  });
  const steps = full(); steps.splice(1, 1, ...[1, 2, 3].map(index => ({ calls: [{ name: 'mcp__official__op', args: { index } }], text: 'Assistant investigation reasoning ' + index + ': ' + 'a'.repeat(12_000) })));
  steps.unshift(call('session__read_source_guide', { source: 'official' }), call('session__read_skill_resource', { skill: 'fixture-skill', path: 'reference.md' }));
  steps.splice(3, 0, call('workflow__read_plan', { offset: 0, limit: 4096 }));
  steps.splice(7, 0, call('session__read_transcript', { throughEntryId: '$latest_compact', query: 'Assistant investigation reasoning 1', limit: 4096 }));
  const resourceText = 'post-compact-skill-resource-marker: verify source evidence'.padEnd(1188, 'r') + 'fixture-leak"marker';
  const actual = await sessionCase(steps, { client: source, setup: async (registry, data, client) => {
    data.text('sources/official/guide.md', 'post-compact-guide-marker: collect only scoped evidence');
    Object.assign(client, { guide: new PrerequisiteManager(data.root, 'official') });
    await registry.register('official', 'mcp', client, new AbortController().signal);
  }, runtime: { contextChars: 70_000, secrets: ['fixture-leak"marker'], userSkills: {
    documents: [{ name: 'fixture-skill', description: 'fixture skill', body: 'Read reference.md when needed.', hash: hash('fixture-skill'), resources: ['reference.md'] }],
    readResource: (_skill, _path, offset, limit) => ({ text: resourceText.slice(offset, offset + limit), hash: hash(resourceText), totalChars: resourceText.length, truncated: offset + limit < resourceText.length }),
  }, onPostCompact: async request => {
    hooks++; assert.ok(request.summary.nextSteps.length); assert.ok(request.keptEntryIds.length >= 2);
    return [{ name: 'Fixture host hook', content: 'post-compact-hook-marker: continue with current host permissions' }];
  } } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  const summaries = actual.requests.filter(request => !request.tools?.length);
  assert.ok(summaries.length >= 1);
  assert.equal(hooks, summaries.length);
  assert.equal(actual.requests.length, steps.length + summaries.length);
  assert.equal(actual.source.calls.length, 3);
  assert.equal(actual.events.filter(event => event.type === 'model_usage').length, actual.requests.length);
  assert.equal(actual.events.filter(event => event.type === 'model_usage' && event.data.purpose === 'summary').length, summaries.length);
  assert.equal(actual.events.find(event => event.type === 'usage_reported')!.data.totalTokens, 120 * actual.requests.length);
  const transcript = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.equal(transcript.filter(entry => entry.type === 'compaction').length, summaries.length);
  assert.equal(transcript.filter(entry => entry.type === 'message').length, 1 + 2 * (steps.length - 1) + 1);
  assert.match(JSON.stringify(transcript), /archived-source-1/);
  const last = actual.requests.at(-1);
  assert.ok(!JSON.stringify(last).includes('archived-source-1'));
  assert.match(JSON.stringify(last), /investigation plan is saved/);
  assert.match(JSON.stringify(last), /TASK CONSTRAINTS/);
  assert.match(JSON.stringify(last), /Current workflow state/);
  assert.match(JSON.stringify(last), /post-compact-hook-marker/);
  assert.match(JSON.stringify(last), /toolResultRefs/);
  assert.match(JSON.stringify(last), /post-compact-guide-marker/);
  assert.match(JSON.stringify(last), /post-compact-skill-resource-marker/);
  assert.match(JSON.stringify(last), /Current tool and MCP catalog/);
  assert.match(JSON.stringify(last), /Execution and agent status/);
  assert.ok(!JSON.stringify(last).includes('fixture-leak'));
  const attachments = transcript.filter(entry => entry.type === 'custom_message' && entry.customType === 'cwatch.post_compact_attachment');
  assert.ok(attachments.length >= 6);
  const firstState = attachments.find(entry => JSON.stringify(entry.content).includes('Current workflow state'));
  assert.match(JSON.stringify(firstState), /verified/);
  assert.match(JSON.stringify(firstState), /collected/);
  assert.equal(actual.state.decisions.filter(decision => decision.kind === 'call_tool' && decision.name === 'session__read_source_guide').length, 1);
  assert.equal(actual.state.decisions.filter(decision => decision.kind === 'call_tool' && decision.name === 'session__read_skill_resource').length, 1);
  assert.equal(actual.state.decisions.filter(decision => decision.kind === 'call_tool' && decision.name === 'workflow__read_plan').length, 1);
  const lookups = actual.state.observations.filter(observation => observation.name === 'session__read_transcript');
  assert.equal(lookups.length, 1); assert.match(JSON.stringify(lookups[0].result), /Assistant investigation reasoning 1/);
  const firstBoundary = transcript.find(entry => entry.type === 'compaction');
  const link = JSON.parse(firstBoundary.summary).transcript;
  assert.equal(link.path, actual.data.path('sessions/' + actual.result.runId + '.jsonl'));
  assert.equal(link.sessionId, actual.result.runId); assert.equal(link.tool, 'session__read_transcript');
  assert.ok(transcript.some(entry => entry.id === link.throughEntryId));
  assert.match(JSON.stringify(last), /transcriptLookup/);
  // The two recent results can still reach a formal summary when assistant text causes pressure.
  assert.ok(summaries.every(request => JSON.stringify(request).includes('Archived tool result (snip)')));
});

check('contract', 'A failed host post-compact hook prevents the next real provider request and commits no boundary', async () => {
  const steps = [plan(), ...[1, 2, 3].map(index => ({ calls: [{ name: 'mcp__official__op', args: {} }], text: 'Assistant context ' + index + ': ' + 'a'.repeat(12_000) })), done];
  const source = new CountingClient([op()], async () => { const payload = fixture(); payload.raw = 'x'.repeat(12_000); return payload; });
  let hookCalls = 0;
  const actual = await sessionCase(steps, { client: source, runtime: { contextChars: 70_000, onPostCompact: async () => { hookCalls++; throw new Error('fixture_post_compact_hook_failed'); } } });
  assert.match(actual.result.error!, /post_compact_hook_failed/); assert.equal(hookCalls, 1);
  assert.ok(!actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl').some(entry => entry.type === 'compaction'));
  const summaryIndex = actual.requests.findIndex(request => !request.tools?.length);
  assert.ok(summaryIndex >= 0); assert.equal(actual.requests.length, summaryIndex + 1);
});

check('integration', 'Real Pi microcompact and paged archive reads avoid summaries and do not repeat source actions', async () => {
  let collected = 0;
  const source = new CountingClient([{ ...op(), inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'], additionalProperties: false } }], async () => {
    const payload = fixture(); payload.raw = 'reread-original-' + ++collected + ':' + 'x'.repeat(10_000); return payload;
  });
  const steps = full();
  steps.splice(1, 1, ...[1, 2, 3, 4, 5].map(index => call('mcp__official__op', { index })), call('session__read_tool_result', { entryId: '$first_source_result', toolCallId: '$from_transcript', offset: 0, limit: 4096 }));
  const actual = await sessionCase(steps, { client: source, runtime: { contextChars: 80_000 } });
  assert.equal(actual.result.status, 'complete', actual.result.error);
  assert.equal(actual.requests.filter(request => !request.tools?.length).length, 0);
  assert.equal(actual.source.calls.length, 5);
  const transcript = actual.data.lines<any>('sessions/' + actual.result.runId + '.jsonl');
  assert.ok(transcript.some(entry => entry.customType === 'cwatch.tool_result_view' && entry.data.mode === 'microcompact'));
  const reread = actual.state.observations.find(observation => observation.name === 'session__read_tool_result')!.result as { content: string };
  assert.match(reread.content, /reread-original-1/);
  assert.ok(actual.events.some(event => event.type === 'execution_started' && actual.data.executions().some(record => record.requestId === event.data.requestId && record.toolBinding.proxy_name === 'session__read_tool_result')));
});

check('contract', 'A large non-raw tool result reaches the next provider request only as a bounded recoverable view', async () => {
  const large = { kind: 'mcp_tool_result', isError: false, arbitraryData: 'HEAD-non-raw:' + 'x'.repeat(180_000) + ':TAIL-non-raw' };
  const actual = await sessionCase([plan(), call('mcp__official__op'), done], { client: new CountingClient([op()], async () => large) });
  assert.equal(actual.requests.length, 3); assert.match(actual.result.error!, /response_before_verified_draft/);
  const result = actual.requests[2].messages.find((message: any) => message.role === 'tool' && message.content.includes('HEAD-non-raw'));
  assert.ok(result); assert.ok(JSON.stringify(result).length < 16_000);
  assert.match(result.content, /TAIL-non-raw/); assert.match(result.content, /session__read_tool_result/);
  assert.match(JSON.stringify(actual.data.lines('sessions/' + actual.result.runId + '.jsonl')), new RegExp('x{180000}'));
  assert.equal(actual.source.calls.length, 1);
});

check('contract', 'Transcript write failure stops a real Pi subprocess before its tool can execute', async () => {
  const actual = await sessionCase([plan(), call('mcp__official__op'), done], {
    onRequest: (_request, index, _registry, data) => {
      if (index !== 1) return;
      const append = data.append.bind(data);
      data.append = (name, value) => {
        if (name.startsWith('sessions/') && (value as any).type === 'message' && (value as any).message.role === 'assistant') throw new Error('fixture_transcript_disk_failed');
        append(name, value);
      };
    },
  });
  assert.match(actual.result.error!, /fixture_transcript_disk_failed/);
  assert.equal(actual.requests.length, 1); assert.equal(actual.source.calls.length, 0);
  assert.equal(actual.data.executions().length, 0);
});
for (const status of [401, 429]) check('contract', 'Pi session preserves provider HTTP ' + status + ' failure and disables hidden retries', async () => {
  const actual = await sessionCase([{ http: status }]);
  assert.equal(actual.result.status, 'failed'); assert.match(actual.result.error!, /provider_unavailable/);
  assert.equal(actual.requests.length, 1); assert.equal(actual.source.calls.length, 0);
});
check('contract', 'Pi session returns redacted tool results to the SDK transcript and persistent Trace', async () => {
  const secret = 'fixture-source-secret-never-real';
  const payload = fixture(); payload.raw += secret;
  const actual = await sessionCase([plan(), call('mcp__official__op'), done], {
    client: new CountingClient([op()], async () => payload), runtime: { secrets: [secret, 'fixture-session-key'] },
  });
  assert.ok(!JSON.stringify(actual.requests).includes(secret));
  assert.deepEqual(validateTrace(actual.events, [secret]), []);
  assert.ok(JSON.stringify(actual.state.observations).includes('[REDACTED]'));
  assert.ok(!JSON.stringify(actual.data.lines('sessions/' + actual.result.runId + '.jsonl')).includes(secret));
});
check('contract', 'Pi session repeated decisions stop without further requests or tool execution', async () => {
  const actual = await sessionCase([call('mcp__missing__op'), call('mcp__missing__op'), call('mcp__missing__op')]);
  assert.match(actual.result.error!, /repeated identical decision/); assert.equal(actual.requests.length, 3);
  assert.equal(actual.state.observations.length, 2); assert.equal(actual.source.calls.length, 0);
});
check('contract', 'Pi session rejects a final answer before producing its verified draft', async () => {
  const actual = await sessionCase([done]);
  assert.match(actual.result.error!, /response_before_verified_draft/); assert.equal(actual.data.executions().length, 0);
});
check('contract', 'Pi session respects cancellation before startup without making a provider request', async () => {
  const controller = new AbortController(); controller.abort(new Error('user_cancelled'));
  const actual = await sessionCase([done], { signal: controller.signal });
  assert.equal(actual.result.status, 'cancelled'); assert.equal(actual.requests.length, 0);
});

for (const mode of ['ask', 'allow-all'] as const) check('integration', 'Pi AgentSession ' + mode + ' routes modifying, sending and publishing through the host policy', async () => {
  for (const action of ['modify', 'send', 'publish'] as const) {
    let prompts = 0;
    const actual = await sessionCase(full(), {
      client: new CountingClient([op(action)], async () => fixture()),
      policy: new ActionPolicy(mode),
      approvals: new ApprovalManager(async () => { prompts++; return true; }),
    });
    assert.equal(actual.result.status, 'complete', actual.result.error);
    assert.equal(actual.result.permissionMode, mode);
    assert.equal(actual.source.calls.length, 1);
    assert.equal(prompts, mode === 'ask' ? 1 : 0);
    assert.equal(actual.events[0].data.permissionMode, mode);
    assert.ok(actual.events.filter(event => event.type === 'policy_decision').every(event => event.data.effectiveMode === mode));
  }
});

function workerPid(data: FileStore): number {
  const file = readdirSync(data.path('traces')).find(name => name.endsWith('.jsonl'))!;
  const ready = data.lines<TraceEvent>('traces/' + file).find(event => event.type === 'agent_process' && event.data.state === 'ready')!;
  assert.notEqual(ready.data.pid, process.pid);
  return ready.data.pid as number;
}
check('integration', 'A killed real Pi worker leaves the host alive and a new SDK session can complete', async () => {
  const crashed = await sessionCase([{ hold: true }], { onRequest: (_request, _index, _registry, data) => { process.kill(workerPid(data), 'SIGKILL'); } });
  assert.equal(crashed.result.status, 'failed'); assert.match(crashed.result.error!, /agent_subprocess_(exit|disconnected)/);
  assert.equal(crashed.data.executions().length, 0);
  const next = await sessionCase(full());
  assert.equal(next.result.status, 'complete', next.result.error);
});
check('integration', 'A real Pi worker crash cancels its in-flight host read and preserves earlier completed work', async () => {
  const late = deferred<unknown>(); let pid = 0, aborted = false;
  const client = new CountingClient([op()], async signal => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    process.kill(pid, 'SIGKILL'); return late.promise;
  });
  const actual = await sessionCase([plan(), call('mcp__official__op')], { client, onRequest: (_request, _index, _registry, data) => { pid = workerPid(data); } });
  assert.equal(actual.result.status, 'failed'); assert.equal(aborted, true);
  const records = actual.data.executions();
  assert.equal(records.find(record => record.sourceSlug === 'official')!.state, 'cancelled');
  assert.equal(records.find(record => record.sourceSlug === 'workflow')!.state, 'completed');
  late.resolve(fixture()); await waitTick();
  assert.deepEqual(actual.data.lines('traces/' + actual.result.runId + '.jsonl'), actual.events);
});

check('contract', 'Pi output token limit reaches the actual provider request', async () => {
  const actual = await sessionCase([plan()], {runtime:{maxOutputTokens:47,maxSteps:1}});
  assert.match(actual.result.error!,/budget_iterations/);
  assert.equal(actual.requests[0].max_tokens ?? actual.requests[0].max_completion_tokens,47);
});
check('contract', 'Pi cumulative tokens reduce the next output allowance and block excess tools', async () => {
  const actual = await sessionCase([plan(),call('mcp__official__op')], {runtime:{maxTokens:200,maxOutputTokens:1000}});
  assert.match(actual.result.error!,/budget_tokens/);
  assert.equal(actual.requests.length,2);
  assert.equal(actual.requests[0].max_tokens ?? actual.requests[0].max_completion_tokens,200);
  assert.equal(actual.requests[1].max_tokens ?? actual.requests[1].max_completion_tokens,80);
  assert.equal(actual.source.calls.length,0);
  assert.equal(actual.data.executions().length,1);
  assert.equal(actual.events.find(e=>e.type==='usage_reported')!.data.totalTokens,240);
});
check('contract', 'Pi missing provider token usage stops instead of treating it as free usage', async () => {
  const actual = await sessionCase([plan()],{usage:null});
  assert.match(actual.result.error!,/budget_usage_unavailable/);
  assert.equal(actual.data.executions().length,0);
  assert.equal(actual.requests.length,1);
});
check('contract', 'Pi streamed response length stops before a tool can execute', async () => {
  const actual = await sessionCase([plan()],{runtime:{maxResponseChars:40}});
  assert.match(actual.result.error!,/budget_response_chars/);
  assert.equal(actual.data.executions().length,0);
  assert.equal(actual.requests.length,1);
  assert.ok(actual.events.some(e=>e.type==='budget_exceeded'));
});
check('contract', 'Pi model request deadline reaps the worker and records no late work', async () => {
  const actual = await sessionCase([plan(),{hold:true}],{runtime:{modelTimeoutMs:3000}});
  assert.match(actual.result.error!,/budget_model_timeout/);
  assert.equal(actual.requests.length,2);
  assert.equal(actual.source.calls.length,0);
  assert.ok(actual.events.some(e=>e.type==='agent_process' && e.data.state==='exited'));
  assert.ok(actual.events.some(e=>e.type==='budget_exceeded'));
});

check('contract','Pi refreshes permission branches and removes write tools before the next real model request',async()=>{
  const policy=new ActionPolicy('allow-all');
  const actual=await sessionCase([plan(),call('mcp__official__op'),done],{policy,client:new CountingClient([op('publish')]),onRequest:(_request,index)=>{if(index===1)policy.setMode('explore');}});
  assert.ok(actual.requests[0].tools.some((tool:any)=>tool.function.name==='mcp__official__op'));
  assert.ok(actual.requests.slice(1).every(request=>!request.tools.some((tool:any)=>tool.function.name==='mcp__official__op')));
  assert.ok(actual.requests[0].messages.some((message:any)=>typeof message.content==='string'&&message.content.includes('PERMISSION MODE: allow-all')));
  assert.ok(actual.requests[1].messages.some((message:any)=>typeof message.content==='string'&&message.content.includes('PERMISSION MODE: explore')));
  assert.equal(actual.source.calls.length,0);
  const contexts=actual.events.filter(e=>e.type==='context_prepared');
  assert.equal(contexts.length,actual.requests.length);assert.equal(contexts[1].data.permissionMode,'explore');
});
