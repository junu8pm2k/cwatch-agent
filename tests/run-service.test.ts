import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, copyFileSync, writeFileSync, utimesSync } from 'node:fs';
import { UserMcpStore } from '@cwatch/shared/mcp/storage';
import { SkillStore } from '@cwatch/shared/skills/storage';
import { resolve } from 'node:path';
import { RunService, HostLockError } from '@cwatch/server-core/runtime/run-service';
import { ReplayModel } from '@cwatch/shared/agent/models';
import { ToolRegistry } from '@cwatch/shared/tools/registry';
import { FileStore } from '@cwatch/shared/sessions/storage';
import { validateTrace, Trace } from '@cwatch/shared/sessions/trace';
import { isInvestigationTask, id, abortable, type ModelPort, type SourceClient } from '@cwatch/core/types';
import type { RunSnapshot } from '@cwatch/core/types/runs';
import { check, store, fixture } from './harness.ts';

import { waitForRun, approvalFixture } from './run-service-fixture.ts';

const start={profile:'standard',mode:'replay',permission:'explore'} as const;
check('integration','RunService streams the real replay pipeline, persists its report and restores history',async()=>{
  const data=store(),service=new RunService({root:process.cwd(),outputRoot:resolve(data.root,'runs')});let runId='';
  try{
    const run=service.start(start);runId=run.id;const updates:RunSnapshot[]=[];const off=service.subscribe(run.id,value=>updates.push(value));
    const finished=await service.wait(run.id);off();assert.equal(finished.status,'complete');assert.equal(finished.claims.length,1);assert.equal(finished.toolCalls,5);assert.equal(finished.approvals.length,0);assert.match(service.report(run.id),/合成测试快照/);
    assert.ok(updates.some(r=>r.activities.some(a=>a.kind==='plan')));const trace=new FileStore(resolve(data.root,'runs',run.id)).lines<import('@cwatch/shared/sessions/trace').TraceEvent>('traces/'+finished.traceRunId+'.jsonl');assert.deepEqual(validateTrace(trace),[]);
    assert.ok(finished.activities.some(a=>a.kind==='analysis'&&a.tool==='workflow__analyze'));
    assert.ok(finished.activities.some(a=>a.kind==='tool'&&a.tool==='web_fetch'));
    assert.ok(isInvestigationTask(finished.task));finished.task.competitor.name='mutated';const restoredTask=service.get(run.id).task;assert.ok(isInvestigationTask(restoredTask));assert.equal(restoredTask.competitor.name,'Node.js');
  }finally{await service.close();}
  const restored=new RunService({root:process.cwd(),outputRoot:resolve(data.root,'runs')});
  try{assert.equal(restored.get(runId).status,'complete');assert.equal(restored.get(runId).claims.length,1);assert.ok(restored.get(runId).activities.length>0);assert.match(restored.report(runId),/合成测试快照/);}finally{await restored.close();}
});
for(const allowed of [true,false])check('integration','RunService '+(allowed?'approves':'denies')+' exactly one host write with its immutable argument hash',async()=>{
  const data=store(),fixture=approvalFixture(),service=new RunService({root:process.cwd(),outputRoot:data.root,...fixture});
  try{
    const run=service.start({...start,permission:'ask'});
    const planned=await waitForRun(service,run.id,r=>r.approvals.some(a=>a.tool==='workflow__save_plan'));
    const planRequest=planned.approvals[0];
    assert.equal(planned.stage,0);assert.ok(planned.plan);assert.equal(fixture.calls.length,0);
    assert.throws(()=>service.respondToApproval(run.id,planRequest.requestId,true,'0'.repeat(64)),/hash_mismatch/);
    service.respondToApproval(run.id,planRequest.requestId,true,planRequest.argsHash);
    const pending=await waitForRun(service,run.id,r=>r.approvals.some(a=>a.tool!=='workflow__save_plan')),request=pending.approvals[0];
    assert.equal(fixture.calls.includes('request_publish'),false);
    assert.throws(()=>service.respondToApproval(run.id,request.requestId,true,'0'.repeat(64)),/hash_mismatch/);
    service.respondToApproval(run.id,request.requestId,allowed,request.argsHash);
    assert.throws(()=>service.respondToApproval(run.id,request.requestId,allowed,request.argsHash),/not_pending/);
    const finished=await service.wait(run.id);assert.ok(['complete','partial'].includes(finished.status));
    assert.equal(fixture.calls.filter(name=>name==='request_publish').length,allowed?1:0);assert.equal(finished.approvals.length,0);
    const records=new FileStore(resolve(data.root,run.id)).executions().filter(r=>r.toolBinding.original_name==='request_publish');assert.equal(records.length,1);assert.equal(records[0].execute_count,allowed?1:0);
  }finally{await service.close();}
});
check('contract','Cancelling a web approval clears it and never executes a late approval',async()=>{
  const data=store(),fixture=approvalFixture(),service=new RunService({root:process.cwd(),outputRoot:data.root,...fixture});
  try{const run=service.start({...start,permission:'ask'}),pending=await waitForRun(service,run.id,r=>r.approvals.length>0),request=pending.approvals[0];assert.equal(request.tool,'workflow__save_plan');service.cancel(run.id);const finished=await service.wait(run.id);assert.equal(finished.status,'cancelled');assert.equal(finished.approvals.length,0);assert.throws(()=>service.respondToApproval(run.id,request.requestId,true,request.argsHash),/not_pending/);assert.deepEqual(fixture.calls,[]);}
  finally{await service.close();}
});
check('contract','RunService capacity and cancellation bound concurrent investigations without mixing their state',async()=>{
  const data=store(),modelFactory=():ModelPort=>({decide:async(_input,signal)=>abortable(new Promise<never>(()=>{}),signal)});
  const service=new RunService({root:process.cwd(),outputRoot:data.root,modelFactory});
  try{const first=service.start(start),second=service.start(start);assert.notEqual(first.id,second.id);assert.throws(()=>service.start(start),/run_capacity/);service.cancel(first.id);assert.equal((await service.wait(first.id)).status,'cancelled');assert.notEqual(service.get(second.id).status,'cancelled');service.cancel(second.id);assert.equal((await service.wait(second.id)).status,'cancelled');}
  finally{await service.close();}
});
check('contract','RunService rejects arbitrary source configuration, unselected sources and unsafe limits',async()=>{
  const data=store(),service=new RunService({root:process.cwd(),outputRoot:data.root});
  try{
    assert.throws(()=>service.start({...start,command:'anything'} as never));assert.throws(()=>service.start({...start,limits:{timeoutMs:99999999}}));
    const task=service.profiles()[0].task;task.allowedSources=['unconfigured'];assert.throws(()=>service.start({...start,task}),/source_not_configured/);assert.equal(service.list().length,0);
    assert.throws(()=>service.report(id()),/run_not_found/);
  }finally{await service.close();}
});
check('contract','RunService enforces an exclusive output lease and marks interrupted persisted runs unknown',async()=>{
  const data=store(),service=new RunService({root:process.cwd(),outputRoot:data.root});
  assert.throws(()=>new RunService({root:process.cwd(),outputRoot:data.root}),/EEXIST/);
  const run=service.start(start);await service.wait(run.id);await service.close();
  const persisted=new FileStore(resolve(data.root,run.id)),summary=persisted.read<{view:RunSnapshot;reportPath?:string}>('summary.json',null!);summary.view.status='running';persisted.write('summary.json',summary);
  let modelCalls=0;const restored=new RunService({root:process.cwd(),outputRoot:data.root,modelFactory:()=>{modelCalls++;throw Error('must_not_restart');}});
  try{assert.equal(restored.get(run.id).status,'unknown');assert.equal(restored.get(run.id).approvals.length,0);assert.equal(modelCalls,0);}finally{await restored.close();}
});
check('contract','RunService recovers stale dead-PID and legacy empty host locks while rejecting live-PID leases',async()=>{
  const data=store(),lockPath=resolve(data.root,'.host.lock');
  const dead=spawnSync(process.execPath,['-e','process.exit(0)']);
  assert.ok(dead.pid && dead.pid>0);

  // 1. Stale dead-PID lock is automatically cleaned and replaced
  writeFileSync(lockPath,JSON.stringify({pid:dead.pid,token:'stale-token',startedAt:new Date().toISOString()}));
  const recovered=new RunService({root:process.cwd(),outputRoot:data.root});
  try{
    recovered.setHostOrigin('http://127.0.0.1:4310');
    const meta=JSON.parse(readFileSync(lockPath,'utf8')) as {pid:number;origin?:string};
    assert.equal(meta.pid,process.pid);
    assert.equal(meta.origin,'http://127.0.0.1:4310');
    assert.throws(()=>new RunService({root:process.cwd(),outputRoot:data.root}),error=>{
      assert.ok(error instanceof HostLockError);
      assert.equal(error.code,'EEXIST');
      assert.equal(error.pid,process.pid);
      assert.equal(error.origin,'http://127.0.0.1:4310');
      return true;
    });
  }finally{await recovered.close();}
  assert.equal(existsSync(lockPath),false);

  // 2. Fresh empty lock respects grace window, whereas legacy old empty lock recovers automatically
  writeFileSync(lockPath,'');
  assert.throws(()=>new RunService({root:process.cwd(),outputRoot:data.root}),/EEXIST/);
  const past=new Date(Date.now()-10_000);
  utimesSync(lockPath,past,past);
  const legacyRecovered=new RunService({root:process.cwd(),outputRoot:data.root});
  await legacyRecovered.close();
  assert.equal(existsSync(lockPath),false);

  // 3. Another live child process holding the lock is never stolen, and once dead it recovers
  const child=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});
  assert.ok(child.pid && child.pid>0);
  try{
    writeFileSync(lockPath,JSON.stringify({pid:child.pid,token:'live-child',startedAt:new Date().toISOString(),origin:'http://127.0.0.1:4310'}));
    assert.throws(()=>new RunService({root:process.cwd(),outputRoot:data.root}),error=>{
      assert.ok(error instanceof HostLockError);
      assert.equal(error.pid,child.pid);
      assert.equal(error.origin,'http://127.0.0.1:4310');
      return true;
    });
  }finally{
    child.kill('SIGTERM');
    await new Promise<void>(resolveExit=>child.once('exit',()=>resolveExit()));
  }
  const afterChildExit=new RunService({root:process.cwd(),outputRoot:data.root});
  await afterChildExit.close();
  assert.equal(existsSync(lockPath),false);
});
check('contract','A UI Trace observer receives a copy only after durable append and cannot corrupt the audit',()=>{
  const data=store();let observed=0;const trace=new Trace(data,'web-task',id(),undefined,event=>{observed++;assert.equal(data.lines(trace.key).length,observed);event.sequence=999;throw Error('broken_ui');});
  trace.emit('run_started');trace.emit('run_completed');assert.equal(observed,2);assert.deepEqual(validateTrace(data.lines(trace.key)),[]);
});

check('contract','RunService exposes enabled custom MCP sources as metadata without resolving or disclosing credentials',async()=>{
  const data=store(),root=resolve(data.root,'workspace');mkdirSync(resolve(root,'examples'),{recursive:true});
  for(const name of ['task.json','task-web.json','task-adapters.json','sources.json','sources-web.json','sources-adapters.json'])copyFileSync(resolve('examples',name),resolve(root,'examples',name));
  new UserMcpStore(root).add({slug:'custom-fixture',transport:'streamable-http',url:'https://mcp-fixture.example/mcp',tokenEnv:'UNRESOLVED_WEB_TEST_SECRET',enabled:true});
  const service=new RunService({root,outputRoot:resolve(data.root,'runs')});
  try{
    const profiles=service.profiles();assert.ok(profiles.every(profile=>profile.sources.some(source=>source.slug==='custom-fixture'&&source.channel==='mcp'&&source.active)));
    assert.ok(!JSON.stringify(profiles).includes('UNRESOLVED_WEB_TEST_SECRET'));
    const ext=service.extensions();
    assert.ok(ext.mcpServers.some(s=>s.slug==='custom-fixture'&&s.enabled&&s.hasAuth));
    assert.ok(!JSON.stringify(ext).includes('UNRESOLVED_WEB_TEST_SECRET'));
    const task=profiles[0].task;task.allowedSources=['custom-fixture'];assert.throws(()=>service.start({...start,task}),/custom_mcp_requires_live_mode/);assert.equal(service.list().length,0);
  }finally{await service.close();}
});

check('integration','RunService deletes completed runs, blocks deleting active runs, and manages skills and MCP tests',async()=>{
  const data=store(),root=resolve(data.root,'workspace');mkdirSync(resolve(root,'examples'),{recursive:true});
  for(const name of ['task.json','task-web.json','task-adapters.json','sources.json','sources-web.json','sources-adapters.json'])copyFileSync(resolve('examples',name),resolve(root,'examples',name));
  new SkillStore(root).installDirectory(resolve('examples/skills/competitor-review'));
  new UserMcpStore(root).add({
    slug:'local-fixture',transport:'stdio',command:'node',
    args:['--experimental-transform-types',resolve('examples/user-mcp-server.ts')],
    defaultAction:'modify',toolSemantics:{get_release:'collect',inspect_environment:'analyze'},enabled:true,
  });
  const blockedModel=():ModelPort=>({decide:async(_input,signal)=>abortable(new Promise<never>(()=>{}),signal)});
  const service=new RunService({root,outputRoot:resolve(data.root,'runs')});
  try{
    const finished=await service.wait(service.start(start).id);
    assert.equal(existsSync(resolve(service.outputRoot,finished.id)),true);
    assert.deepEqual(service.delete(finished.id),{deleted:finished.id});
    assert.equal(service.list().length,0);
    assert.equal(existsSync(resolve(service.outputRoot,finished.id)),false);
    assert.throws(()=>service.get(finished.id),/run_not_found/);

    const detail=service.skillDetail('competitor-review');
    assert.equal(detail.kind,'user');assert.equal(detail.enabled,true);assert.ok(detail.body.length>0);
    const toggledSkill=service.toggleSkill('competitor-review',false);
    assert.equal(toggledSkill.userSkills.find(s=>s.name==='competitor-review')?.enabled,false);
    const toggledMcp=service.toggleMcp('local-fixture',false);
    assert.equal(toggledMcp.mcpServers.find(m=>m.slug==='local-fixture')?.enabled,false);
    const tested=await service.testMcp('local-fixture');
    assert.equal(tested.ok,true);assert.ok(tested.tools.some(t=>t.name==='get_release'&&t.action==='collect'));
  }finally{await service.close();}

  const blocking=new RunService({root:process.cwd(),outputRoot:resolve(data.root,'runs-active'),modelFactory:blockedModel});
  try{
    const activeRun=blocking.start(start);
    assert.throws(()=>blocking.delete(activeRun.id),/run_active/);
    blocking.cancel(activeRun.id);await blocking.wait(activeRun.id);
    assert.deepEqual(blocking.delete(activeRun.id),{deleted:activeRun.id});
  }finally{await blocking.close();}
});

check('integration', 'RunService tags parallel call_tools batches with batchId/callId and marks soft tool failures as failed activities', async () => {
  const data = store();
  let round = 0;
  const service = new RunService({
    root: process.cwd(),
    outputRoot: resolve(data.root, 'runs-parallel'),
    modelFactory: () => ({
      decide: async () => round++ === 0
        ? {
          kind: 'call_tools',
          calls: [
            { sdkToolCallId: 'sdk-ok', name: 'web_fetch', args: { url: 'https://ok.example' } },
            { sdkToolCallId: 'sdk-soft-fail', name: 'web_fetch', args: { url: 'https://timeout.example' } },
          ],
        }
        : { kind: 'respond', text: 'done' },
    }),
    configureRegistry: async (registry, signal) => {
      await registry.register('web', 'builtin', {
        listTools: async () => [{ name: 'web_fetch', namespace: 'native', description: 'mock fetch', action: 'collect', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, additionalProperties: false } }],
        callTool: async (_name, args) => String((args as { url?: string }).url).includes('timeout')
          ? { status: 'timeout', error: 'upstream_timeout', provenance: 'live', signals: [], raw: '' }
          : { status: 'success_with_data', provenance: 'live', signals: [], raw: 'ok' },
        close: async () => {},
      }, signal);
    },
  });
  try {
    const started = service.start({
      profile: 'agent',
      mode: 'replay',
      permission: 'explore',
      task: { kind: 'agent', taskId: 'parallel-batch-check', instruction: 'Run parallel fetch', allowedSources: ['web'] },
    });
    const done = await service.wait(started.id);
    assert.ok(done.status === 'complete' || done.status === 'partial', done.error);
    const starts = done.activities.filter(a => a.tool === 'web_fetch' && a.message.startsWith('准备调用 '));
    assert.equal(starts.length, 2);
    assert.ok(starts[0].batchId && starts[0].batchId === starts[1].batchId);
    assert.equal(starts[0].batchSize, 2);
    assert.deepEqual(starts.map(a => a.callId), ['sdk-ok', 'sdk-soft-fail']);
    const finishes = done.activities.filter(a => a.tool === 'web_fetch' && !a.message.startsWith('准备调用 '));
    assert.equal(finishes.length, 2);
    const okFinish = finishes.find(a => a.callId === 'sdk-ok')!;
    const failFinish = finishes.find(a => a.callId === 'sdk-soft-fail')!;
    assert.equal(okFinish.kind, 'tool');
    assert.equal(okFinish.state, 'completed');
    assert.equal(failFinish.kind, 'error');
    assert.equal(failFinish.state, 'failed');
    assert.match(failFinish.detail ?? '', /upstream_timeout/);
  } finally {
    await service.close();
  }
});

check('integration', 'RunService plan and tool approvals wait without automatic expiry or timeout closing the run', async () => {
  const data = store(), fixture = approvalFixture();
  const service = new RunService({ root: process.cwd(), outputRoot: data.root, ...fixture });
  try {
    const run = service.start({ ...start, permission: 'ask', limits: { timeoutMs: 1000, toolTimeoutMs: 1000 } });
    const planned = await waitForRun(service, run.id, r => r.approvals.some(a => a.tool === 'workflow__save_plan'));
    const planReq = planned.approvals[0];
    assert.equal(planReq.expiresAt, undefined);
    // Exceed both timeoutMs and toolTimeoutMs (1000ms) while waiting for plan approval.
    await new Promise(resolve => setTimeout(resolve, 1150));
    assert.equal(service.get(run.id).status, 'awaiting_approval');
    service.respondToApproval(run.id, planReq.requestId, true, planReq.argsHash);

    const pending = await waitForRun(service, run.id, r => r.approvals.some(a => a.tool !== 'workflow__save_plan'));
    const toolReq = pending.approvals[0];
    assert.equal(toolReq.expiresAt, undefined);
    // Exceed both timeoutMs and toolTimeoutMs again while waiting for tool approval.
    await new Promise(resolve => setTimeout(resolve, 1150));
    assert.equal(service.get(run.id).status, 'awaiting_approval');
    service.respondToApproval(run.id, toolReq.requestId, true, toolReq.argsHash);

    const finished = await service.wait(run.id);
    assert.equal(finished.status, 'complete', finished.error);
    assert.equal(fixture.calls.filter(name => name === 'request_publish').length, 1);
  } finally {
    await service.close();
  }
});

check('integration', 'RunService projects verified web_fetch evidence cards for generic agent answers and restores them on restart', async () => {
  const data = store();
  const pricingUrl = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';
  const uncitedHitUrl = 'https://thirdparty.example/deepseek-pricing-blog';
  const service = new RunService({
    root: process.cwd(),
    outputRoot: resolve(data.root, 'runs'),
    modelFactory: () => new ReplayModel([
      { kind: 'call_tool', name: 'web_search', args: { query: 'DeepSeek API pricing', limit: 5 } },
      { kind: 'call_tool', name: 'web_fetch', args: { url: pricingUrl } },
      { kind: 'respond', text: `## DeepSeek API 价格\n\n来源：[DeepSeek 官方 API 文档：模型 & 价格](${pricingUrl})` },
    ]),
    configureRegistry: async (registry, signal) => {
      await registry.register('web', 'builtin', {
        listTools: async () => [
          { name: 'web_search', namespace: 'native', description: 'mock search', action: 'collect', inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
          { name: 'web_fetch', namespace: 'native', description: 'mock fetch', action: 'collect', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, additionalProperties: false } },
        ],
        callTool: async (name) => name === 'web_search'
          ? {
              status: 'success_with_data',
              provenance: 'live',
              signals: [],
              raw: JSON.stringify({ results: [{ url: uncitedHitUrl }] }),
              searchResults: [
                {
                  url: uncitedHitUrl,
                  title: 'Third-party Pricing Blog',
                  snippet: 'Unofficial summary of API pricing.',
                  published_at: null,
                  retrieved_at: '2026-12-04T11:34:41.510Z',
                },
              ],
            }
          : {
              status: 'success_with_data',
              provenance: 'live',
              signals: [],
              raw: '# 模型 & 价格\n下表所列模型价格以“百万 tokens”为单位。',
              pages: [
                {
                  url: pricingUrl,
                  title: '',
                  text: '[跳转到主要内容](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/#skip)\n# 模型 & 价格\n下表所列模型价格以“百万 tokens”为单位，包含输入缓存命中、输入缓存未命中与输出计费。',
                  published_at: null,
                  retrieved_at: '2026-12-04T11:35:15.322Z',
                  truncated: false,
                },
              ],
            },
        close: async () => {},
      }, signal);
    },
  });
  let runId = '';
  try {
    const started = service.start({
      profile: 'agent',
      mode: 'replay',
      permission: 'explore',
      task: { kind: 'agent', taskId: 'agent-web-evidence-01', instruction: 'deepseek API 价格', allowedSources: ['web'] },
    });
    runId = started.id;
    const done = await service.wait(runId);
    assert.equal(done.status, 'complete', done.error);
    assert.equal(done.claims.length, 0);
    assert.equal(done.evidence?.length, 1, 'Fetched page should appear as a single verified evidence card without uncited search noise');
    const card = done.evidence![0];
    assert.equal(card.url, pricingUrl);
    assert.equal(card.title, 'DeepSeek 官方 API 文档：模型 & 价格');
    assert.equal(card.domain, 'api-docs.deepseek.com');
    assert.equal(card.provenance, 'live');
    assert.equal(card.snapshotVerified, true);
    assert.ok(card.snapshotHash && card.snapshotHash.length === 64);
    assert.ok(card.excerpt?.includes('百万 tokens'));
  } finally {
    await service.close();
  }

  const runStore = new FileStore(resolve(data.root, 'runs', runId));
  const saved = runStore.read<{ view: RunSnapshot; reportPath?: string }>('summary.json', null!);
  delete saved.view.evidence;
  runStore.write('summary.json', saved);

  const restored = new RunService({ root: process.cwd(), outputRoot: resolve(data.root, 'runs') });
  try {
    const view = restored.get(runId);
    assert.equal(view.evidence?.length, 1);
    assert.equal(view.evidence![0].url, pricingUrl);
    assert.equal(view.evidence![0].snapshotVerified, true);
  } finally {
    await restored.close();
  }
});
