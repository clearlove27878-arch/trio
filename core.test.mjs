import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Core} from './core.mjs';
import {catalog} from './checks/catalog.mjs';
import {route} from './planner/router.mjs';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';

const cwd=fs.realpathSync(import.meta.dirname);
test('看板只取当前卡与有限预览，排除已归档、失败、超长及在途回执',t=>{
  const c=new Core(':memory:',{catalog});t.after(()=>c.close());
  assert.deepEqual(c.panel('-'),{rooms:[],recent:[],room:null});
  const card=(host,state,extra={})=>{
    const room=c.create({...ticket,host,files:[],prompt:'你好',ds:false});
    return c.change(room.id,(r,a)=>{a.state=state;Object.assign(a,extra)});
  };
  for(let i=0;i<10;i++)card('codex','done');
  const large=card('codex','done',{result:'长'.repeat(16000)});
  const live=card('antigravity','running',{call:randomUUID()});
  const ready=card('codex','ready');
  const failed=card('codex','failed');
  const old=card('antigravity','ready');c.change(old.id,r=>{r.archived=true});
  c.list=()=>assert.fail('panel loaded the entire history');
  const data=c.panel('-','codex','follow');
  assert.equal(data.room.id,ready.id);
  assert.equal(data.rooms.length,14);
  assert.ok(data.rooms.find(x=>x.id===live.id).live);
  assert.ok(!data.rooms.some(x=>x.id===old.id));
  assert.equal(data.recent.length,6);
  assert.ok(data.recent.every(x=>x.phase==='已验收'&&x.id!==large.id));
  assert.ok(!JSON.stringify(data).includes('长'.repeat(100)));
  assert.equal(c.panel('-','all').room.id,live.id);
  assert.equal(c.panel(failed.id,'antigravity','pinned').room.id,failed.id);
  assert.deepEqual(c.panel(ready.id).recent,[]);
  assert.equal(c.panel(failed.id,'antigravity','follow').room.id,live.id);
  assert.equal(c.db.isTransaction,false);
});
test('切换任务最多 50 条，跨端保留选中和运行中的旧卡，完整历史不变',t=>{
  const c=new Core(':memory:',{catalog});t.after(()=>c.close());
  const card=(host='codex',live=false)=>{
    const {id}=c.create({...ticket,host,prompt:'你好',files:[],ds:false});
    // A shared stamp exercises the picker’s rowid tie-breaker.
    c.change(id,(r,a)=>{
      r.updated='2026-01-01T00:00:00.000Z';
      a.state=live?'running':'done';
      if(live)a.call=randomUUID();
    });
    return id;
  };
  const pinned=card(),old=card(),ag=card('antigravity',true),codex=card('codex',true);
  const ids=Array.from({length:46},()=>card()).reverse();
  assert.equal(c.panel('-').rooms.length,50);
  ids.unshift(card());
  assert.deepEqual(c.panel('-').rooms.map(x=>x.id),[...ids,codex,ag,old]);
  for(let i=0;i<30;i++)ids.unshift(card());
  const changes=()=>c.db.prepare('SELECT total_changes() AS n').get().n;
  const snapshot=changes();
  const data=c.panel(pinned,'antigravity','pinned');
  assert.equal(data.room.id,pinned);
  assert.deepEqual(data.rooms.map(x=>x.id),[...ids.slice(0,47),codex,ag,pinned]);
  assert.ok(data.rooms.every(x=>!('order' in x)));
  for(const [host,choice] of [['antigravity',ag],['codex',codex],['all',codex]]){
    const follow=c.panel('-',host,'follow');
    assert.equal(follow.room.id,choice);
    assert.deepEqual(follow.rooms.map(x=>x.id),[...ids.slice(0,48),codex,ag]);
    assert.ok(follow.recent.every(x=>follow.rooms.some(y=>y.id===x.id)));
  }
  assert.equal(changes(),snapshot);
  assert.equal(c.list().length,81);
  assert.equal(c.read(old).archived,undefined);
  assert.equal(c.panel(old).room.id,old);
});
test('运行任务超过上限也不超出 50 条，不挤掉其他主控当前选中的任务',t=>{
  const c=new Core(':memory:',{catalog});t.after(()=>c.close());
  const ids=[];
  for(let i=0;i<55;i++){
    const {id}=c.create({...ticket,prompt:'你好',files:[],ds:false,host:i===0?'antigravity':'codex'});
    c.change(id,(_,a)=>{a.call=randomUUID();a.state='running'});
    ids.unshift(id);
  }
  const data=c.panel('-','antigravity','follow');
  assert.equal(data.room.id,ids.at(-1));
  assert.deepEqual(data.rooms.map(x=>x.id),[...ids.slice(0,49),ids.at(-1)]);
  assert.ok(data.rooms.every(x=>x.live));
});
test('预览按 UTF-8 字节累计限额，面板读取失败后不遗留事务',t=>{
  const [c,id]=make(t);
  for(let i=0;i<8;i++){
    const x=c.create({...ticket,files:[],prompt:'你好',ds:false});
    c.change(x.id,(_,a)=>{a.state='done';a.result='长'.repeat(9000)});
  }
  const data=c.panel('-');
  assert.equal(data.recent.length,3);
  assert.ok(Buffer.byteLength(JSON.stringify(data.recent))<96*1024);
  const saved=c.view;
  c.view=()=>{throw Error('mock read failure')};
  assert.throws(()=>c.panel(id),/mock read failure/);
  c.view=saved;
  assert.equal(c.command(id,'allow').grant,'once');
});
const ticket={prompt:'用 DS 编写脚本',files:['test.mjs'],workspace:cwd,thread:'test-thread-a',acceptance:['通过测试']};
function make(t,adapter={},opts={}){
  const c=new Core(':memory:',Object.assign(adapter,{catalog}));t.after(()=>c.close());
  return [c,c.create({...ticket,...opts}).id];
}
const result=(stage='plan',opts={})=>({status:'succeeded',mode:stage,workspace:cwd,jobId:'job-'+stage,sessionId:'original',sessionIdVerified:true,actualChanges:{total:stage==='plan'?0:1,files:stage==='plan'?[]:[{path:'test.mjs'}],outsideScopeCount:0},finalSummary:'初测',usage:{inputTokens:30,cacheReadTokens:80,outputTokens:9},...opts});
function fake(overrides={}){
  const sent=[];
  return {sent,async ds(kind,args){
    sent.push([kind,args]);
    if(kind==='deepseek_start')return {ok:true,jobId:'job-'+args.mode};
    if(kind==='deepseek_status'){const stage=args.jobId.slice(4);return result(stage,overrides[stage])}
    throw Error('unexpected request');
  }};
}
test('提及和点名都不等于同意，首次授权前不外发',async t=>{
  const a=fake(),[c,id]=make(t,a);
  assert.equal(c.view(await c.run(id)).phase,'等待 DS 授权');assert.equal(a.sent.length,0);
  assert.throws(()=>c.claim(id),/先授权/);
});
test('计划、主控核验、同会话写入、独立验收，一次授权',async t=>{
  const a=fake(),[c,id]=make(t,a);c.command(id,'allow');
  const planned=await c.run(id);assert.equal(planned.tasks[0].state,'planned');
  assert.throws(()=>c.command(id,'approve-plan',{digest:'bad'}),/失效/);
  assert.equal(a.sent.length,2);assert.deepEqual(a.sent[0][1].allowFiles,[]);
  c.command(id,'approve-plan',{digest:planned.tasks[0].plan.digest});
  const written=await c.run(id);assert.equal(a.sent[2][1].sessionId,'original');
  assert.deepEqual(a.sent[2][1].allowFiles,['test.mjs']);
  assert.deepEqual(c.view(written).usage,{input:220,output:18});assert.equal(c.view(written).phase,'待主控验收');
  assert.throws(()=>c.command(id,'done',{task:'accept'}),/证据/);
  assert.equal(c.view(c.command(id,'done',{task:'accept',note:'已复测'})).phase,'已验收');
});
test('提前授权仅限本任务，拒绝重复派发和同目录并发写',t=>{
  const [c,id]=make(t);c.command(id,'auto');c.claim(id);
  const other=c.create(ticket);assert.equal(other.grant,'ask');c.command(other.id,'allow');
  assert.throws(()=>c.claim(id));assert.throws(()=>c.claim(other.id),/未结束/);
});
test('Codex 仅沿用同一对话的授权，旧项目免询问无效，撤回后旧卡也不能派发', async t=>{
  const api=fake(),enabled=new Set();
  const c=new Core(':memory:',Object.assign(api,{catalog,codexConsent:id=>enabled.has(id)}));
  t.after(()=>c.close());
  c.db.prepare('INSERT INTO grants VALUES(?,?)').run('codex',cwd);
  const off=c.create(ticket);
  assert.equal(off.grant,'off');
  assert.ok(!off.tasks.some(task=>task.owner==='deepseek'));
  assert.throws(()=>c.command(off.id,'allow'));
  enabled.add(ticket.thread);
  const on=c.create(ticket);
  assert.equal(on.grant,'auto');
  assert.throws(()=>c.command(on.id,'remember'),/对话/);
  assert.equal(c.create({...ticket,thread:'different'}).grant,'off');
  assert.equal(c.create({...ticket,ds:false}).grant,'off');
  assert.equal(c.create({...ticket,prompt:'不要用 DS 写代码'}).grant,'off');
  assert.equal((await c.run(on.id)).tasks[0].state,'planned');
  const next=c.create(ticket);
  assert.equal(next.grant,'auto');
  enabled.clear();
  assert.throws(()=>c.claim(next.id),/未授权/);
  assert.equal(api.sent.length,2);
});
test('反重力免询问按主控和项目持久化，拒绝优先，停止同时关闭后续免询问',async()=>{
  const ticket={host:'antigravity',prompt:'用 DS 编写脚本',files:['test.mjs'],workspace:cwd,thread:'test-thread-a',acceptance:['通过测试']};
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'trio-policy-')),file=path.join(folder,'state.db');
  const c=new Core(file,{catalog}),a=fake();
  const pending=c.create(ticket),approved=c.create(ticket);
  c.command(approved.id,'remember');
  assert.equal(c.read(approved.id).grant,'auto');
  assert.equal(c.read(pending.id).grant,'ask');
  c.close();
  const next=new Core(file,Object.assign(a,{catalog}));
  try{
    const disallowed=next.create({...ticket,prompt:'不要用 DS 写代码'});
    assert.equal(disallowed.grant,'off');assert.throws(()=>next.command(disallowed.id,'remember'));
    assert.equal(next.create({...ticket,host:'codex'}).grant,'ask');
    assert.equal(next.create({...ticket,workspace:folder}).grant,'ask');
    const future=next.create({...ticket,thread:'new-thread'});
    assert.equal(future.grant,'auto');
    assert.equal((await next.run(future.id)).tasks[0].state,'planned');
    next.command(future.id,'stop');assert.equal(next.create(ticket).grant,'ask');
    next.command(approved.id,'remember');next.command(approved.id,'forget');
    assert.equal(next.create(ticket).grant,'ask');
    assert.equal(next.read(approved.id).grant,'auto');
  }finally{next.close();fs.rmSync(file);fs.rmdirSync(folder)}
});
test('改派受版本约束，过期按钮不能重新授权，拒绝优先',t=>{
  const [c,id]=make(t);c.command(id,'stop');
  assert.throws(()=>c.command(id,'allow',{},1),/变更/);
  assert.throws(()=>c.command(id,'assign',{task:'build',owner:'deepseek'}));
  assert.equal(c.read(id).tasks[0].owner,'codex');
  const other=c.create({...ticket,prompt:'不要用 DS 编写脚本'});assert.throws(()=>c.command(other.id,'auto'));
});
test('未获终态时禁止移交，停用后迟到结果不能触发写入',async t=>{
  const [c,id]=make(t);c.command(id,'auto');const req=c.claim(id);
  c.change(id,(_,a)=>{a.job='job-plan'});const off=c.command(id,'stop');
  assert.equal(c.view(off).phase,'终止待确认');
  assert.throws(()=>c.command(id,'handover'));assert.throws(()=>c.command(id,'auto'));
  const active=c.settle(id,req.tasks[0].call,result());assert.equal(active.tasks[0].owner,'codex');assert.equal(active.grant,'off');
  assert.throws(()=>c.settle(id,req.tasks[0].call,result()));assert.equal(active.tasks[0].plan,undefined);
});
test('拒绝无真实会话、只读期间写入和写入换会话',async t=>{
  for(const [phase,data] of [['plan',{sessionIdVerified:false}],['plan',{actualChanges:{total:1}}],['write',{sessionId:'other'}],['write',{actualChanges:{total:1,files:[{path:'oops'}],outsideScopeCount:1}}]]){
    const [c,id]=make(t,fake({[phase]:data}));c.command(id,'auto');let r=await c.run(id);
    if(phase==='write'){c.command(id,'approve-plan',{digest:r.tasks[0].plan.digest});r=await c.run(id)}
    assert.equal(r.tasks[0].state,'failed');
  }
});
test('撤销已审方案后不能沿用写入凭据',async t=>{
  const [c,id]=make(t,fake());c.command(id,'auto');const r=await c.run(id);c.command(id,'stop');
  c.command(id,'auto');assert.throws(()=>c.command(id,'approve-plan',{digest:r.tasks[0].plan.digest}));
  assert.equal(c.read(id).tasks[0].owner,'codex');
});
test('原子拒绝冒名作业，重启后可从原编号继续查询',async t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'trio-case-'));const file=path.join(folder,'state.db');
  const c=new Core(file,{catalog});const {id}=c.create(ticket);c.command(id,'auto');const item=c.claim(id).tasks[0];
  c.change(id,(_,a)=>{a.job='job-plan'});assert.throws(()=>c.settle(id,item.call,result('plan',{jobId:'foreign'})));c.close();
  const a=fake(),reopened=new Core(file,Object.assign(a,{catalog}));
  try{assert.equal((await reopened.poll(id)).tasks[0].state,'planned');assert.equal(a.sent.length,1);assert.equal(a.sent[0][0],'deepseek_status')}finally{reopened.close();fs.rmSync(file);fs.rmdirSync(folder)}
});
test('反重力方向的文字调用与编码共用停用开关',async t=>{
  const calls=[];const [c,id]=make(t,{async ds(n){calls.push(n);return {ok:true,reply:'ok'}}},{host:'antigravity',textReview:true,prompt:'整理示例文字',files:[]});
  await c.run(id);assert.deepEqual(calls,[]);c.command(id,'stop');await c.run(id);assert.deepEqual(calls,[]);
  const second=c.create({...ticket,host:'antigravity',textReview:true,prompt:'整理示例文字',files:[]});
  c.command(second.id,'allow');await c.run(second.id);assert.deepEqual(calls,['ask_deepseek']);
});
test('本机确认的文件清单之外不允许写入',t=>{
  const [c]=make(t);for(const f of ['../a','C:\\x','.git/config','x:y','*.js','/tmp/file','planner'])assert.throws(()=>c.create({...ticket,files:[f]}));
});
test('测试输入与主指令分开，保留真实禁止条件',()=>{
  const r=route({...ticket,prompt:'使用 DS 编写用例，测试输入“只读审阅，不要修改”，测试用例“停用 DS”'});
  assert.equal(r.tasks[0].owner,'deepseek');
  assert.equal(route({...ticket,prompt:'“停用 DS”，用 DS 编写脚本'}).tasks[0].owner,'codex');
  assert.equal(route({...ticket,prompt:'仅审阅，不要修改文件'}).tasks.some(t=>t.id==='build'),false);
});
test('首项改派给主控后不执行外部审阅',async t=>{
  const [c,id]=make(t,{}, {prompt:'复核架构',files:[]});c.command(id,'assign',{task:'review',owner:'codex'});
  assert.equal(c.view(await c.run(id)).phase,'待主控处理');
});
test('不同进程的面板授权能让等待中的主控自动续跑',async ()=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'trio-grant-'));const file=path.join(folder,'state.db');
  const a=fake(),master=new Core(file,Object.assign(a,{catalog})),panel=new Core(file,{catalog});
  try{
    const {id}=master.create(ticket);
    const run=master.run(id,{waitMs:1800,interval:10});
    assert.equal(a.sent.length,0);
    panel.command(id,'allow',{},1);
    assert.equal((await run).tasks[0].state,'planned');
    assert.equal(a.sent.filter(([op])=>op==='deepseek_start').length,1);
  }finally{master.close();panel.close();fs.rmSync(file);fs.rmdirSync(folder)}
});
test('等待授权期间停用，无调用且自动返回主控',async t=>{
  const a=fake(),[c,id]=make(t,a);
  const run=c.run(id,{waitMs:1000,interval:10});c.command(id,'stop');
  assert.equal((await run).tasks[0].owner,'codex');assert.equal(a.sent.length,0);
});
test('显式上报的子任务完成前不能验收',t=>{
  const [c,id]=make(t,{}, {prompt:'查表',files:[]});
  const detail={agent:'scanner',note:'核对样本',state:'running'};
  c.command(id,'note',detail);assert.throws(()=>c.command(id,'done',{task:'accept',note:'复核'}));
  c.command(id,'note',{...detail,state:'done'});c.command(id,'done',{task:'accept',note:'复核'});
  assert.equal(c.view(c.read(id)).members.length,1);
});
test('写作与文件生成共用调度，文稿由主控确认后才允许生成',async t=>{
  const a=fake(),[c,id]=make(t,a,{prompt:'请撰写开题报告，使用 DS 生成 Word 文档'});
  c.command(id,'allow');
  const r=await c.run(id);assert.deepEqual(r.tasks.map(x=>x.id),['draft','build','accept']);
  assert.equal(a.sent.length,0);
  assert.throws(()=>c.command(id,'assign',{task:'draft',owner:'deepseek'}));
  c.command(id,'done',{task:'draft',note:'文稿已核对'});
  assert.equal((await c.run(id)).tasks[1].state,'planned');
  const paper=route({...ticket,prompt:'润色论文摘要'});
  assert.deepEqual(paper.tasks.map(x=>x.id),['draft','accept']);
  assert.deepEqual(route({...ticket,prompt:'只审阅论文，不要改写正文'}).tasks.map(x=>x.id),['review','accept']);
});
test('反重力原生审阅只接收原目录、原派发、桥接登记的 Codex 线程，不能重放',async t=>{
  const thread=randomUUID();
  let session;
  const [c,id]=make(t,{reviewThread:(dir,name)=>dir===cwd&&name===session?thread:null},
    {host:'antigravity',files:[],prompt:'只读复核原方案'});
  const first=c.nativeReview(id);
  assert.equal(first.dispatch.tool,'codex_bridge/agent_codex');
  session=first.dispatch.arguments.session_id;
  assert.equal(first.dispatch.arguments.mode,'review');
  assert.equal(c.view(await c.run(id)).awaitingReview.session_id,session);
  assert.throws(()=>c.nativeReview(id));
  const good={status:'success',agent:'codex',cwd,session_id:session,mode:'review',thread_id:thread,reply:'82.0%'};
  for(const fields of [{mode:'write'},{cwd:path.dirname(cwd)},{session_id:'foreign'},{thread_id:randomUUID()},{status:'running'},{reply:''}])
    assert.throws(()=>c.receiveReview(id,{...good,...fields}));
  const finished=c.receiveReview(id,good);
  assert.equal(finished.tasks[0].reviewThread,thread);
  assert.equal(finished.tasks[0].reviewSession,session);
  assert.equal(finished.tasks[0].result,'82.0%');
  assert.throws(()=>c.receiveReview(id,good));
});
test('反重力原生审阅失败后重新派发使用新标识，旧回执无效',t=>{
  const [c,id]=make(t,{}, {host:'antigravity',files:[],prompt:'只读复核'});
  const first=c.nativeReview(id).dispatch.arguments;
  const timeout={...first,status:'timeout',agent:'codex'};
  assert.equal(c.receiveReview(id,timeout).tasks[0].state,'failed');
  c.command(id,'retry');
  assert.notEqual(c.nativeReview(id).dispatch.arguments.session_id,first.session_id);
  assert.throws(()=>c.receiveReview(id,timeout));
});
test('失去启动回执后仅找回唯一匹配的作业，不会再派一份',async t=>{
  const calls=[],jobs={};
  let proof;
  const api={
    jobIds:()=>Object.keys(jobs),
    jobFile:(job,file)=>file?{taskSha256:proof}:jobs[job],
    async ds(kind,args){
      calls.push(kind);
      if(kind==='deepseek_start'){
        proof=createHash('sha256').update(args.task).digest('hex');
        jobs['job-plan']={jobId:'job-plan',workspace:cwd,createdAt:new Date().toISOString(),mode:'plan',scope:[]};
        throw Error('模拟回执丢失');
      }
      assert.equal(args.jobId,'job-plan');
      return result();
    }
  };
  const [c,id]=make(t,api);c.command(id,'allow');
  assert.equal(c.view(await c.run(id)).phase,'待核对原调用');
  const original=jobs['job-plan'];
  for(const mismatch of [{jobId:'other'},{workspace:path.dirname(cwd)},{mode:'write'},{scope:[{path:'test.mjs',isDir:false}]},{createdAt:'2000-01-01T00:00:00Z'}]){
    jobs['job-plan']={...original,...mismatch};await assert.rejects(c.recover(id),/唯一/);
  }
  jobs['job-plan']=original;
  const real=proof;proof='wrong';await assert.rejects(c.recover(id),/唯一/);proof=real;
  jobs.extra={...original,jobId:'extra'};await assert.rejects(c.recover(id),/唯一/);delete jobs.extra;
  assert.equal(c.view(await c.run(id)).phase,'计划待主控复核');
  assert.deepEqual(calls,['deepseek_start','deepseek_status']);
  await assert.rejects(c.recover(id));
});
test('写入断线后停用，核对会话和清单再取消，缺报不计零',async t=>{
  const api=fake();
  const base=api.ds.bind(api);
  let job,proof;
  api.jobFile=(_,file)=>file?{taskSha256:proof}:job;
  api.jobIds=()=>['job-write'];
  const calls=[];
  api.ds=async(kind,args)=>{
    if(kind==='deepseek_start'&&args.mode==='write'){
      job={jobId:'job-write',mode:'write',workspace:cwd,createdAt:new Date().toISOString(),sessionRequested:args.sessionId,scope:[{path:'test.mjs',isDir:false}]};
      proof=createHash('sha256').update(args.task).digest('hex');
      throw Error('连接中断');
    }
    if(args.jobId==='job-write'){
      calls.push(kind);
      return result('write',{status:'cancelled',usage:null});
    }
    return base(kind,args);
  };
  const [c,id]=make(t,api);c.command(id,'allow');
  const plan=await c.run(id);c.command(id,'approve-plan',{digest:plan.tasks[0].plan.digest});
  await c.run(id);c.command(id,'stop');
  job.sessionRequested='other';await assert.rejects(c.recover(id));job.sessionRequested='original';
  job.scope[0].isDir=true;await assert.rejects(c.recover(id));job.scope[0].isDir=false;
  job.scope[0].path='other';await assert.rejects(c.recover(id));job.scope[0].path='test.mjs';
  const end=c.view(await c.recover(id));
  assert.equal(end.tasks[0].owner,'codex');assert.equal(end.grant,'off');
  assert.equal(end.usageComplete,false);assert.equal(end.usageMissing,1);
  assert.deepEqual(end.usage,{input:110,output:9});
  assert.deepEqual(end.attempts.map(a=>[a.stage,a.status]),[['plan','succeeded'],['write','cancelled']]);
  assert.equal(end.attempts[1].usage,null);
  assert.deepEqual(calls,['deepseek_cancel','deepseek_status']);
});
test('再次运行只查询在途作业，同时到达的相同终态只结算一次',async t=>{
  const a=fake({plan:{status:'running'}}),[c,id]=make(t,a);c.command(id,'allow');
  await c.run(id);
  const finishes=[];
  a.ds=(kind,args)=>new Promise(resolve=>{assert.equal(kind,'deepseek_status');finishes.push(resolve)});
  const one=c.run(id),two=c.poll(id);
  assert.equal(finishes.length,2);
  finishes.forEach(end=>end(result()));
  await Promise.all([one,two]);
  const view=c.view(c.read(id));
  assert.equal(view.usageComplete,true);assert.equal(view.usageMissing,0);
  assert.equal(view.attempts.length,1);assert.deepEqual(view.usage,{input:110,output:9});
});
test('主控复核期间目标文件被更改或新建，不允许继续写入',async t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'trio-drift-'));
  const target=path.join(folder,'test.mjs');
  try{
    for(const existing of [false,true]){
      if(existing)fs.writeFileSync(target,'before');
      const a=fake({plan:{workspace:folder}}),[c,id]=make(t,a,{workspace:folder});
      c.command(id,'allow');
      const r=await c.run(id);c.command(id,'approve-plan',{digest:r.tasks[0].plan.digest});
      fs.writeFileSync(target,'user changed');
      await assert.rejects(c.run(id),/已变化/);
      assert.equal(a.sent.length,2);assert.equal(fs.readFileSync(target,'utf8'),'user changed');
      assert.equal(c.command(id,'handover').tasks[0].owner,'codex');
    }
  }finally{if(fs.existsSync(target))fs.unlinkSync(target);fs.rmdirSync(folder)}
});
test('拒绝 Windows 路径别名、硬链接和密钥文件',t=>{
  const [c]=make(t);
  for(const files of [['.env.local'],['.git /HEAD'],['nul.txt'],['sub/.. /data'],['x.'],['a','A']])
    assert.throws(()=>c.create({...ticket,files}));
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'trio-link-')),target=path.join(folder,'target');
  const alias=path.join(folder,'alias');
  try{
    fs.writeFileSync(target,'original');
    try{fs.linkSync(target,alias)}
    catch(e){
      if(e.code!=='EPERM')throw e;
      t.diagnostic('沙箱禁建硬链接，模拟文件系统报告两个链接');
      fs.copyFileSync(target,alias);
      const stat=fs.lstatSync;
      t.mock.method(fs,'lstatSync',(name,...args)=>{
        const s=stat(name,...args);
        if(name===alias)s.nlink=2;
        return s;
      });
    }
    assert.throws(()=>c.create({...ticket,workspace:folder,files:['alias']}),/硬链接/);
  }finally{if(fs.existsSync(alias))fs.unlinkSync(alias);fs.unlinkSync(target);fs.rmdirSync(folder)}
});
test('心跳失联和终态分开，禁止提前接管，工具摘要不记录工具参数',async t=>{
  const a=fake({plan:{status:'running'}}),[c,id]=make(t,a);c.command(id,'allow');
  const r=await c.run(id);assert.equal(c.view(r).observation,'unavailable');
  a.heartbeat=()=>({phase:'running',at:new Date(Date.now()-65000).toISOString()});
  const v=c.view(r);assert.equal(v.phase,'运行中');assert.equal(v.observation,'stale');
  assert.deepEqual(v.tasks.at(-1).blockedBy,['build']);
  assert.throws(()=>c.command(id,'handover'));
  a.heartbeat=()=>({phase:'running',at:new Date().toISOString()});assert.equal(c.view(r).observation,'recent');
  const seen=c.view(c.settle(id,r.tasks[0].call,result('plan',{modelEvidence:{tools:{
    count:2,errors:0,names:['read','unexpected argument'],raw:'private'}}})));
  assert.deepEqual(seen.attempts[0].tools,{count:2,errors:0,names:['read']});
  assert.equal(seen.observation,null);
});
test('旧任务通过启动和回执数识别缺报，读取时不改写历史记录',t=>{
  const [c,id]=make(t);
  const r=c.read(id);delete r.attempts;
  r.events.push({actor:'deepseek',msg:'作业已启动 · job-old',at:r.created});
  const view=c.view(r);
  assert.equal(view.usageComplete,false);assert.equal(view.usage,null);
  assert.equal(view.events.length,r.events.length+1);assert.match(view.events.at(-1).msg,/未回报/);
});
test('同意前手动改派也会产生预估，空审阅不解锁后续工作',async t=>{
  const a=fake(),[c,id]=make(t,a,{prompt:'只改一行脚本，修复拼写'});
  assert.equal(c.view(c.read(id)).estimate.inputMax,0);
  c.command(id,'assign',{task:'build',owner:'deepseek'});
  const v=c.view(await c.run(id));
  assert.ok(v.estimate.inputMax>0&&v.estimate.outputMax>0);assert.equal(v.phase,'等待 DS 授权');assert.equal(a.sent.length,0);
  a.review=async()=>({status:'success',reply:'  '});
  const second=c.create({...ticket,prompt:'先审阅，再用 DS 编写脚本'});
  c.command(second.id,'allow');
  const next=c.view(await c.run(second.id));
  assert.equal(next.phase,'任务失败');assert.equal(a.sent.length,0);
});
const pair={files:[],acceptance:[],prompt:'请 Gemini 和 DS 并行只读核算增长率',reviewModel:'gemini-4-neon-low',reviewTask:'核算 80 到 100 的增幅',dsTask:'给出 a 到 b 的增长率公式'};
function parallelAdapter(){
  const review=Promise.withResolvers(),ds=Promise.withResolvers(),ready=Promise.withResolvers();
  const sent=[];
  const api={review:async(...args)=>{sent.push(['review',...args]);return review.promise},
    async ds(kind,args){
      sent.push([kind,args]);
      if(kind==='deepseek_start')return {ok:true,jobId:'job-plan'};
      if(kind==='deepseek_cancel')return {ok:true};
      if(kind==='deepseek_status'){ready.resolve();return ds.promise}
      throw Error('unexpected request');
    }};
  return {api,sent,ready:ready.promise,review,ds};
}
for(const reverse of [false,true])test('同卡两项只读并发，按调用匹配乱序回执 · '+(reverse?'DS 先完成':'Gemini 先完成'),async t=>{
  const x=parallelAdapter(),[c,id]=make(t,x.api,pair);
  c.command(id,'allow');
  const run=c.run(id);
  await x.ready;
  const view=c.view(c.read(id));
  assert.equal(view.phase,'并行中');
  assert.deepEqual(view.tasks.filter(t=>t.active&&t.current).map(t=>t.owner),['antigravity','deepseek']);
  assert.equal(view.tasks[0].observation,null);assert.equal(view.tasks[1].observation,'unavailable');
  assert.equal(x.sent[0][4],pair.reviewModel);assert.ok(!x.sent[0][3].includes(pair.dsTask));
  assert.equal(x.sent[1][1].mode,'plan');assert.deepEqual(x.sent[1][1].allowFiles,[]);
  assert.ok(!x.sent[1][1].task.includes(pair.reviewTask));
  assert.throws(()=>c.command(id,'done',{task:'accept',note:'bad'}));
  const review=()=>x.review.resolve({status:'success',reply:'25%'});
  const analysis=()=>x.ds.resolve(result('plan',{finalSummary:'(b-a)/a'}));
  (reverse?analysis:review)();
  await new Promise(setImmediate);
  assert.equal(c.view(c.read(id)).tasks.filter(t=>t.active).length,1);
  (reverse?review:analysis)();
  const done=c.view(await run);
  assert.equal(done.phase,'待主控验收');assert.deepEqual(done.tasks.slice(0,2).map(t=>t.result),['25%','(b-a)/a']);
  assert.equal(x.sent.filter(a=>a[0]==='deepseek_start').length,1);
  assert.equal(done.usageMissing,0);assert.equal(done.attempts.length,1);
  assert.throws(()=>c.command(id,'approve-plan',{digest:'x'}));
  assert.equal(c.view(c.command(id,'done',{task:'accept',note:'通过'})).phase,'已验收');
});
test('并行评审超时后仅重试评审，保留已交回的 DS 成果和用量',async t=>{
  const x=parallelAdapter(),[c,id]=make(t,x.api,pair);
  c.command(id,'allow');
  const run=c.run(id);
  await x.ready;
  x.review.resolve({status:'timeout'});
  x.ds.resolve(result('plan',{finalSummary:'(b-a)/a'}));
  const first=await run;
  assert.deepEqual(first.tasks.slice(0,2).map(t=>t.state),['failed','done']);
  assert.equal(first.tasks[0].failureKind,'timeout');
  c.command(id,'retry');
  x.api.review=async(...args)=>{
    assert.equal(args[5],Math.min(900,first.tasks[0].timeoutSeconds*2));
    return {status:'success',reply:'25%'};
  };
  const done=c.view(await c.run(id));
  assert.equal(done.phase,'待主控验收');
  assert.deepEqual(done.tasks.slice(0,2).map(t=>t.result),['25%','(b-a)/a']);
  assert.equal(x.sent.filter(a=>a[0]==='deepseek_start').length,1);
  assert.equal(done.attempts.length,1);
  assert.deepEqual(c.read(id).usage,first.usage);
});
test('单卡等待一次授权，复核先结束也能继续，停用及重复 run 不重复发送',async t=>{
  const x=parallelAdapter(),[c,id]=make(t,x.api,pair);
  const run=c.run(id,{waitMs:2000,interval:10});
  x.review.resolve({status:'success',reply:'25%'});
  await new Promise(setImmediate);
  assert.equal(x.sent.length,1);c.command(id,'allow');await x.ready;
  const second=c.run(id);
  c.command(id,'stop');
  const stopping=c.poll(id);
  x.ds.resolve(result('plan',{status:'cancelled'}));await Promise.all([run,second,stopping]);
  const r=c.view(c.read(id));
  assert.equal(r.tasks[0].state,'done');assert.equal(r.tasks[1].owner,'codex');
  assert.equal(x.sent.filter(a=>a[0]==='deepseek_start').length,1);
  assert.equal(x.sent.filter(a=>a[0]==='deepseek_cancel').length,1);
  assert.equal(r.attempts.length,1);
});
test('评审中可单独停止 DS，其他房间不得抢占同目录并行任务',async t=>{
  const x=parallelAdapter(),[c,id]=make(t,x.api,pair);c.command(id,'allow');
  const run=c.run(id);await x.ready;
  const other=c.create({...ticket,files:[],prompt:'复核需求'});
  assert.throws(()=>c.claim(other.id),/未结束/);
  c.command(id,'stop');
  const stop=c.poll(id);
  x.ds.resolve(result('plan',{status:'cancelled'}));await stop;
  assert.equal(c.read(id).tasks[0].state,'running');
  x.review.resolve({status:'success',reply:'25%'});await run;
  assert.equal(c.read(id).tasks[1].owner,'codex');
  assert.equal(c.read(id).tasks[0].result,'25%');
});
test('文件任务的只读计划可与评审同时执行，评审前无法解锁写入',async t=>{
  const x=parallelAdapter(),[c,id]=make(t,x.api,{...pair,prompt:'独立复核并同时使用 DS 编写脚本',files:ticket.files,acceptance:ticket.acceptance});
  c.command(id,'allow');const run=c.run(id);await x.ready;
  x.ds.resolve(result());await new Promise(setImmediate);
  const digest=c.read(id).tasks[1].plan.digest;
  assert.throws(()=>c.command(id,'approve-plan',{digest}));
  assert.throws(()=>c.claim(id,false,'build'));
  x.review.resolve({status:'success',reply:'通过'});await run;
  c.command(id,'approve-plan',{digest});
  assert.equal(c.claim(id).tasks[1].stage,'write');
});
test('反重力主控只派发原生 Codex 一次，DS 文本复核独立结算',async t=>{
  const pending=Promise.withResolvers();let sent=0;
  const [c,id]=make(t,{async ds(name,args){sent++;assert.equal(name,'ask_deepseek');assert.equal(args.text,pair.dsTask);return pending.promise}},
    {...pair,host:'antigravity',reviewModel:undefined,textReview:true,prompt:'让 Codex 和 DS 并行复核'});
  c.command(id,'allow');const request=c.nativeReview(id),session=request.dispatch.arguments.session_id;
  await c.alongside(id,'wrong');
  assert.equal(sent,0);const running=c.alongside(id,session);
  await c.alongside(id,session);assert.equal(sent,1);
  assert.equal(c.view(c.read(id)).phase,'并行中');
  const receipt={status:'success',agent:'codex',cwd,session_id:session,mode:'review',thread_id:randomUUID(),reply:'25%'};
  c.receiveReview(id,receipt);assert.throws(()=>c.receiveReview(id,receipt));
  pending.resolve({ok:true,reply:'(b-a)/a',usage:{prompt_tokens:39,completion_tokens:8}});await running;
  const v=c.view(c.read(id));assert.equal(v.phase,'待主控验收');assert.equal(v.usage.input,39);
});
test('明确串行、禁用 DS 和纯问句均不会触发双派发',async t=>{
  const [c,id]=make(t,{}, {...pair,prompt:'先复核再交给 DS 写公式'});
  assert.deepEqual(c.read(id).tasks[1].needs,['review']);
  assert.ok(!route({...pair,ds:false}).tasks.some(t=>t.owner==='deepseek'));
  assert.ok(!route({prompt:'Gemini 与 DS 能不能并行？'}).tasks.some(t=>t.owner==='deepseek'));
  assert.deepEqual(route({prompt:'请同时派发 Gemini 和 DS 核算增长率'}).tasks.map(t=>t.owner),['antigravity','deepseek','codex']);
  const listed=route({prompt:'营收从 200 到 230。\n1. Gemini：核算增幅。\n2. DeepSeek：给出增长率公式。'});
  assert.deepEqual(listed.tasks.slice(0,2).map(t=>[t.summary,t.needs]),[['核算增幅',[]],['给出增长率公式',[]]]);
});

function reverseText(t,api={}){
  const [c,id]=make(t,api,{...pair,host:'antigravity',reviewModel:undefined,textReview:true,prompt:'让 Codex 和 DS 并行复核'});
  c.command(id,'allow');
  const session=c.nativeReview(id).dispatch.arguments.session_id;
  const receive=()=>c.receiveReview(id,{status:'success',agent:'codex',cwd,session_id:session,mode:'review',thread_id:randomUUID(),reply:'25%'});
  return {c,id,session,receive};
}
test('回放 DS 实测数字答复，保留多数字和未要求纯数字的原文',async t=>{
  for(const [brief,reply,result] of [
    ['计算 200 的 15% 是多少。只回复数字。','文字清晰无歧义；按该要求应回复：30。','30'],
    ['只回复数字','也可能是20，答案：30。','也可能是20，答案：30。'],
    ['只回复数字','-3.50%','-3.50%'],['核算并解释','答案：30。','答案：30。']
  ]){
    const [c,id]=make(t,{async ds(name,args){assert.match(args.instruction,/直接完成/);return {ok:true,reply}}},
      {host:'antigravity',textReview:true,files:[],prompt:'核算数字',dsTask:brief});
    c.command(id,'allow');await c.run(id);assert.equal(c.read(id).tasks[0].result,result);
  }
});
test('桌面票据绑定原生审阅，错误、重复或停用后的票据不能触发第二个请求',async t=>{
  let count=0;
  const {c,id,session,receive}=reverseText(t,{async ds(){count++;return {ok:true,reply:'30'}}});
  assert.throws(()=>c.offer(id,'wrong',0));
  const key=c.offer(id,session,0);
  assert.ok(!JSON.stringify(c.view(c.read(id))).includes(key));
  await assert.rejects(c.receiveTicket(id,randomUUID()),/失效/);
  assert.equal(count,0);receive();
  await c.receiveTicket(id,key);await assert.rejects(c.receiveTicket(id,key),/失效/);
  assert.equal(count,1);assert.equal(c.view(c.read(id)).phase,'待主控验收');
  const x=reverseText(t),old=x.c.offer(x.id,x.session,120000);
  x.c.command(x.id,'stop');await assert.rejects(x.c.receiveTicket(x.id,old),/失效/);
});
test('入口未接收时撤销票据，原生回交后前台仅执行 DS 一次',async t=>{
  let calls=0;
  const {c,id,session,receive}=reverseText(t,{async ds(){calls++;return {ok:true,reply:'30'}}});
  const key=c.offer(id,session,0);c.withdraw(id,key);
  await assert.rejects(c.receiveTicket(id,key));receive();
  await c.run(id);await c.run(id);assert.equal(calls,1);
});
test('旧版文本中断核实后释放锁，不伪造回执，明确重试只重新发 DS',async t=>{
  let sent=0;
  const {c,id,receive}=reverseText(t,{
    async inspectText(probe){assert.equal(probe.session,'trio_'+id);return {missing:true}},
    async ds(name,args,onStart){sent++;onStart(4567);assert.notEqual(args.session_id,'trio_'+id);
      return {ok:true,reply:'30',usage:{prompt_tokens:88,completion_tokens:10}}}
  });
  c.claim(id,false,'text');receive();const before=c.read(id).tasks[0];
  await assert.rejects(c.recoverText(id),/等待期/);
  c.change(id,(r,item)=>{item.started=new Date(Date.now()-260000).toISOString();delete item.worker;delete item.textSession});
  assert.equal(c.view(c.read(id)).phase,'待核对原调用');
  const ended=await c.recoverText(id);
  assert.equal(ended.tasks[1].state,'failed');assert.equal(ended.attempts[0].status,'interrupted');
  assert.equal(c.view(ended).usageMissing,1);assert.deepEqual(ended.tasks[0],before);
  await c.run(id);assert.equal(sent,0);await assert.rejects(c.recoverText(id));
  c.command(id,'retry');await c.run(id);
  const v=c.view(c.read(id));assert.equal(v.phase,'待主控验收');assert.equal(sent,1);
  assert.equal(v.usage.input,88);assert.equal(v.usageMissing,1);assert.equal(v.tasks[1].result,'30');
  assert.deepEqual(c.read(id).tasks[0],before);
});
test('原进程活动时拒绝释放，已提交的回执可以找回，重复核对不重复入账',async t=>{
  let busy=true;
  const {c,id,receive}=reverseText(t,{async inspectText(probe){
    assert.ok(probe.expected.endsWith(pair.dsTask));return busy?{busy:true}:{reply:'30'};
  }});
  c.claim(id,false,'text');receive();
  c.change(id,(r,item)=>{item.started=new Date(0).toISOString()});
  await assert.rejects(c.recoverText(id),/仍在使用/);assert.ok(c.read(id).tasks[1].call);busy=false;
  const states=await Promise.allSettled([c.recoverText(id),c.recoverText(id)]);
  assert.equal(states.filter(s=>s.status==='fulfilled').length,1);
  const v=c.view(c.read(id));assert.equal(v.tasks[1].result,'30');assert.equal(v.usage,null);assert.equal(v.attempts.length,1);
  assert.equal(v.phase,'待主控验收');
});
test('取消中的文本任务只有核实原请求后才能交还，恢复不会撤销停用',async t=>{
  const {c,id,receive}=reverseText(t,{async inspectText(){return {missing:true}}});
  c.claim(id,false,'text');receive();c.command(id,'stop');
  assert.throws(()=>c.command(id,'handover',{task:'text'}));
  c.change(id,(r,item)=>{item.started=new Date(0).toISOString()});
  const r=await c.recoverText(id);assert.equal(r.grant,'off');assert.equal(r.tasks[1].owner,'antigravity');assert.ok(!r.tasks[1].call);
  assert.throws(()=>c.command(id,'retry'));
});
