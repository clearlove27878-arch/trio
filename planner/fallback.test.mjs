import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Core} from '../core.mjs';
import {catalog} from '../checks/catalog.mjs';
import {runReview} from '../adapters.mjs';

const absent=()=>{throw Object.assign(Error('本地启动器缺失'),{rejected:true,transportUnavailable:true})};
function setup(t,api={},spec={}){
  const workspace=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'trio-fallback-')));
  const c=new Core(':memory:',{catalog,review:absent,ds:absent,moduleTurn:absent,...api});
  t.after(()=>{c.close();fs.rmSync(workspace,{recursive:true,force:true})});
  const {id}=c.create({thread:'main-fallback',workspace,prompt:'调用 Neon 核算 17+26',...spec});
  return {c,id,workspace,reply:{status:'success',agent:'antigravity',mode:'review',cwd:workspace,reply:'43'}};
}

test('真实启动器缺失只开放一次原生 MCP，保留模型、目录和只读约束',async t=>{
  const {c,id,workspace,reply}=setup(t,{review:()=>runReview('trio-absent-'+randomUUID(),[],{timeout_seconds:600})});
  assert.throws(()=>c.fallback(id,'review'));
  const failed=await c.run(id);
  assert.equal(failed.tasks[0].fallbackTool,'antigravity_bridge/ask_antigravity');
  const {dispatch}=c.fallback(id,'review');
  assert.equal(dispatch.tool,failed.tasks[0].fallbackTool);
  assert.equal(dispatch.arguments.model,'gemini-4-neon-high');
  assert.equal(dispatch.arguments.mode,'review');
  assert.equal(dispatch.arguments.cwd,workspace);
  assert.equal(dispatch.arguments.timeout,600);
  assert.match(dispatch.arguments.prompt,/17\+26/);
  assert.throws(()=>c.fallback(id,'review'));
  assert.throws(()=>c.command(id,'handover'));
  const again=c.view(await c.run(id));
  assert.ok(!again.dispatch&&again.awaitingMcp.call===dispatch.call);
  assert.throws(()=>c.receiveMcp(id,randomUUID(),reply));
  assert.throws(()=>c.receiveMcp(id,dispatch.call,{...reply,cwd:os.tmpdir()}));
  assert.throws(()=>c.receiveMcp(id,dispatch.call,{...reply,mode:'execute'}));
  assert.equal(c.receiveMcp(id,dispatch.call,reply).tasks[0].result,'43');
  assert.throws(()=>c.receiveMcp(id,dispatch.call,reply));
  assert.equal(c.view(c.command(id,'done',{task:'accept',note:'已核对'})).phase,'已验收');
});

test('超时、回执丢失、权限拒绝、已启动进程、成功都不开放回退',async t=>{
  for(const review of [
    ()=>({status:'timeout'}),()=>({status:'success',reply:'43'}),
    ()=>{throw Error('回执中断')},
    ()=>{throw Object.assign(Error('桥接无法启动 ENOENT'),{rejected:true})},
    (...args)=>{args.at(-1)(123);absent()}
  ]){
    const {c,id}=setup(t,{review});
    assert.equal((await c.run(id)).tasks[0].fallbackTool,undefined);
    assert.throws(()=>c.fallback(id,'review'));
  }
});

test('同卡并发只有 Neon 启动失败，已完成的 DS 步骤不再调用',async t=>{
  const calls=[];
  const {c,id,reply}=setup(t,{codexConsent:()=>true,
    async review(){await new Promise(resolve=>setImmediate(resolve));absent()},
    async ds(name,args){
      calls.push(name);
      if(name==='deepseek_start')return {ok:true,jobId:'only-job'};
      return {status:'succeeded',jobId:args.jobId,mode:'plan',workspace:reply.cwd,
        sessionId:'ds-one',sessionIdVerified:true,actualChanges:{total:0},finalSummary:'43'};
    }
  },{prompt:'调用 DS 和 Neon 各算 17+26'});
  const failed=await c.run(id);
  assert.equal(failed.tasks[1].state,'done');
  assert.throws(()=>c.fallback(id,'build'));
  const {dispatch}=c.fallback(id,'review');
  c.receiveMcp(id,dispatch.call,reply);
  assert.equal(c.view(await c.run(id)).phase,'待主控验收');
  assert.deepEqual(calls,['deepseek_start','deepseek_status']);
});

test('原生 DS 只接收本线程的原作业，计划和写入复用同一会话，撤权立即阻止切换',async t=>{
  let enabled=true,job,proof,terminal;
  const {c,id,workspace}=setup(t,{
    codexConsent:()=>enabled,
    jobFile:(key,file)=>file==='prompt.json'?{taskSha256:proof}:file==='result.json'?terminal:job
  },{prompt:'只用 DS 编写脚本',files:['sum.mjs'],acceptance:['初测']});
  for(const mode of ['plan','write']){
    const failed=await c.run(id);
    assert.equal(failed.tasks[0].fallbackTool,'deepseek_harness/deepseek_start');
    enabled=false;
    assert.throws(()=>c.fallback(id,'build'),/未授权/);
    enabled=true;
    const {dispatch}=c.fallback(id,'build'),args=dispatch.arguments;
    assert.equal(args.mode,mode);
    assert.equal(args.sessionId,mode==='plan'?undefined:'matched');
    assert.deepEqual(args.allowFiles,mode==='plan'?[]:['sum.mjs']);
    const jobId='job-'+mode;
    proof=createHash('sha256').update(args.task).digest('hex');
    job={jobId,mode,workspace,createdAt:new Date().toISOString(),sessionRequested:args.sessionId,
      scope:args.allowFiles.map(path=>({path,isDir:false}))};
    assert.throws(()=>c.receiveMcp(id,dispatch.call,{jobId}),/不匹配/);
    job.codexThreadId='main-fallback';
    c.receiveMcp(id,dispatch.call,{jobId});
    assert.throws(()=>c.receiveMcp(id,dispatch.call,{jobId}));
    assert.throws(()=>c.fallback(id,'build'));
    terminal={jobId,mode,workspace,status:'succeeded',sessionId:'matched',sessionIdVerified:true,
      actualChanges:{total:args.allowFiles.length,files:job.scope,outsideScopeCount:0},finalSummary:'核对完成'};
    const task=(await c.poll(id)).tasks[0];
    if(mode==='plan'){
      assert.equal(task.state,'planned');
      assert.throws(()=>c.fallback(id,'build'));
      c.command(id,'approve-plan',{digest:task.plan.digest});
    }else assert.equal(task.state,'done');
  }
});

test('反重力主控的 DS 文本保留会话与用量，停用后不再派发',async t=>{
  for(const stop of [true,false]){
    const {c,id}=setup(t,{}, {host:'antigravity',textReview:true,prompt:'核算数字',dsTask:'请只答数字，17+26'});
    assert.throws(()=>c.fallback(id,'text'));
    c.command(id,'allow');await c.run(id);
    if(stop){
      c.command(id,'stop');
      assert.throws(()=>c.fallback(id,'text'));continue;
    }
    const {dispatch:d}=c.fallback(id,'text');
    assert.equal(d.tool,'deepseek_MCP/ask_deepseek');
    assert.equal(d.arguments.session_id,'trio_'+d.call);
    assert.equal(d.arguments.reasoning_effort,'high');
    const receipt={ok:true,model:'deepseek-flash',reply:'43',usage:{prompt_tokens:6,completion_tokens:1}};
    assert.throws(()=>c.receiveMcp(id,d.call,{...receipt,session_id:'other'}));
    const view=c.view(c.receiveMcp(id,d.call,receipt));
    assert.equal(view.tasks[0].state,'done');
    assert.equal(view.usageMissing,0);
    assert.deepEqual(view.usage,{input:6,output:1});
  }
});

test('反重力原生单次回退仍校验交付文件，不伪造续接，也不把已开始的会话改为单轮',async t=>{
  const spec={prompt:'请 Neon 生成 result.txt 文件',files:['result.txt'],acceptance:['一行数字']};
  const {c,id,workspace,reply}=setup(t,{},spec);
  await c.run(id);
  const {dispatch:d}=c.fallback(id,'module');
  assert.equal(d.arguments.mode,'review');
  assert.match(d.arguments.prompt,/result\.txt/);
  const response={...reply,reply:JSON.stringify({files:[{path:'result.txt',content:'43'}]})};
  const module=c.receiveMcp(id,d.call,response).tasks[0];
  assert.equal(module.state,'done');
  assert.equal(module.conversation,undefined);
  assert.equal(fs.readFileSync(path.join(workspace,'result.txt'),'utf8'),'43');
  for(const flags of [{directWrite:true},{prompt:'请 Neon 两轮生成 result.txt 文件'}]){
    const other=setup(t,{},{...spec,...flags});
    assert.equal((await other.c.run(other.id)).tasks[0].fallbackTool,undefined);
    assert.throws(()=>other.c.fallback(other.id,'module'));
  }
  const prev=setup(t,{moduleTurn:p=>p.round===1?
    {status:'success',conversation:randomUUID(),reply:'计划',resumed:false,directWrite:false}:absent()},spec);
  await prev.c.run(prev.id);
  assert.throws(()=>prev.c.fallback(prev.id,'module'));
});
