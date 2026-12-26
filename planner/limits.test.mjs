import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Core} from '../core.mjs';
import {catalog} from '../checks/catalog.mjs';
import {runReview} from '../adapters.mjs';
import {plan} from './models.mjs';
import {outerWaitMs,textWaitMs} from './limits.mjs';

const spec={thread:'timeout-test',workspace:import.meta.dirname,files:[],ds:false,
  prompt:'请 Neon High 起草完整中文口播',reviewTask:'写完整口播，约1650—1850个汉字，分七节。只返回正文。'};
function setup(t,api={}){
  const c=new Core(':memory:',{catalog,...api});t.after(()=>c.close());return c;
}
const past=(seconds)=>new Date(Date.now()-1000*seconds).toISOString();
const legacy='Exceeded 180s; the child process tree was terminated';

test('跨主会话共享队列按入队顺序自动执行，等待不计时，不重复派发',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'trio-queue-')),db=path.join(root,'state.db');
  const gate=Promise.withResolvers(),calls=[];
  const api={catalog,async review(owner,cwd,prompt,model,effort,seconds){
    calls.push([prompt.at(-1),model,seconds]);
    if(calls.length===1)await gate.promise;
    return {status:'success',reply:'ok'};
  }};
  const a=new Core(db,api),b=new Core(db,api);
  t.after(()=>{a.close();b.close();fs.rmSync(root,{recursive:true,force:true})});
  const [one,two,three]=['甲','乙','丙'].map(tag=>a.create({...spec,thread:randomUUID(),reviewTask:'只读核查'+tag}).id);
  const running=a.run(one),second=b.run(two),third=a.run(three);
  const q=b.view(b.read(two)),queued=q.tasks[0];
  assert.equal(q.phase,'等待调度');assert.equal(queued.state,'queued');
  assert.ok(queued.queuedAt&&!queued.started&&queued.active);
  assert.equal(b.view(await b.run(two)).rev,q.rev);
  assert.equal(calls.length,1);
  assert.throws(()=>b.settle(two,b.read(two).tasks[0].call,{status:'success',reply:'伪造'}),/尚未派发/);
  assert.throws(()=>b.command(two,'retry'));
  gate.resolve();
  await Promise.all([running,second,third]);
  assert.deepEqual(calls,['甲','乙','丙'].map(tag=>[tag,'gemini-4-neon-high',600]));
  for(const id of [two,three]){
    const r=a.read(id),s=r.tasks[0];
    assert.ok(s.started>=s.queuedAt);assert.equal(s.state,'done');
    assert.equal(r.events.filter(e=>e.msg.includes('等待调度')).length,1);
  }
});
test('桥接明确未启动才等待外部锁，嵌套、超时、断线和同文报错不重发',async t=>{
  const busy={status:'delegation_blocked',error:'The bridge already has an active delegation; nested and concurrent calls are rejected'};
  let probes=0,calls=0;
  const c=setup(t,{bridgeBusy:async()=>++probes===1,review:async()=>++calls===1?busy:{status:'success',reply:'ok'}});
  const {id}=c.create(spec),run=c.run(id);
  await new Promise(setImmediate);
  assert.equal(c.view(c.read(id)).phase,'等待调度');
  assert.equal((await run).tasks[0].state,'done');assert.equal(calls,2);assert.equal(probes,2);
  for(const status of ['failed','timeout','interrupted','recursion_blocked','authorization_required']){
    let n=0;
    const other=setup(t,{review:async()=>{n++;return {...busy,status}}});
    const r=await other.run(other.create(spec).id);
    assert.equal(r.tasks[0].state,'failed');assert.equal(n,1);
  }
});
test('反向原生请求等待队头交回后才生成一次 dispatch，可安全撤销尚未派发的排队任务',async t=>{
  const gate=Promise.withResolvers(),c=setup(t,{review:async()=>gate.promise});
  const run=c.run(c.create(spec).id);
  const reverse={...spec,host:'antigravity',prompt:'请 Codex 复核完整口播'};
  const id=c.create(reverse).id,cancelled=c.create(spec).id;
  const request=c.scheduledNative(id);
  await new Promise(setImmediate);
  const waiting=c.view(c.read(id));
  assert.equal(waiting.phase,'等待调度');assert.ok(!waiting.awaitingReview);
  const canceled=c.run(cancelled);
  const cancelRev=c.read(cancelled).rev;
  c.command(cancelled,'handover',{task:'review'},cancelRev);
  gate.resolve({status:'success',reply:'ok'});await run;
  const native=await request;
  assert.equal(native.dispatch.tool,'codex_bridge/agent_codex');
  assert.equal(native.dispatch.arguments.session_id,native.awaitingReview.session_id);
  assert.throws(()=>c.command(id,'handover'),/未确认/);
  assert.equal((await canceled).tasks[0].owner,'codex');
  assert.equal(c.peers().length,1);
});
test('排队进程已终止才释放未派发的旧号码，保留原卡供主控确认',async t=>{
  const c=setup(t,{workersBusy:()=>false,review:async()=>({status:'success',reply:'ok'})});
  const old=c.create(spec).id,next=c.create(spec).id;
  c.claim(old,false,'review',false,{busy:true});
  c.change(old,(_,a)=>{a.worker=9876543});
  assert.equal((await c.run(next)).tasks[0].state,'done');
  const previous=c.read(old).tasks[0];
  assert.equal(previous.state,'failed');assert.match(previous.result,/未派发/);
  assert.ok(!previous.call);
});

test('预演和真实派发使用同一预算，长文按要求完整回交，不调用 DS',async t=>{
  let calls=0;
  const reply='正文'.repeat(3000)+'结尾';
  const c=setup(t,{async review(owner,cwd,prompt,model,effort,seconds,onStart){
    calls++;assert.equal(owner,'antigravity');assert.equal(model,'gemini-4-neon-high');
    assert.equal(effort,'high');assert.equal(seconds,600);assert.ok(!prompt.includes('简短答复'));
    assert.ok(prompt.endsWith(spec.reviewTask));onStart(12345);
    return {status:'success',elapsed_seconds:211,reply};
  }});
  const r=c.create(spec);
  assert.equal(plan(spec,catalog).tasks[0].timeoutSeconds,r.tasks[0].timeoutSeconds);
  assert.equal(outerWaitMs(r.tasks[0].timeoutSeconds),660000);
  const v=c.view(await c.run(r.id));
  assert.equal(v.tasks[0].result,reply);assert.equal(v.tasks[0].state,'done');
  assert.equal(calls,1);assert.equal(v.tasks[0].bridgePid,undefined);
  assert.equal(c.read(r.id).tasks[0].worker,undefined);
});
test('普通评审默认十分钟，旧待派发卡沿用新默认值，明确指定的五分钟不变',t=>{
  const c=setup(t);
  const short={...spec,host:'antigravity',prompt:'请 Codex 核算',reviewTask:'核算 2+2'};
  const queued=c.create(short);
  assert.equal(queued.tasks[0].timeoutSeconds,600);
  c.change(queued.id,(_,a)=>{a.timeoutSeconds=300});
  assert.equal(c.nativeReview(queued.id).dispatch.arguments.timeout,600);
  const fixed=c.create({...short,reviewTimeoutSeconds:300});
  assert.equal(c.nativeReview(fixed.id).dispatch.arguments.timeout,300);
});
test('明确限时不被重试放宽，无效值在建单前拒绝',async t=>{
  const c=setup(t,{async review(){return {status:'timeout',reply:'未完成内容'}}});
  for(const value of [-1,0,1,29,60.2,901,'600',null,true]){
    assert.throws(()=>c.create({...spec,reviewTimeoutSeconds:value}),/整数秒/);
  }
  assert.equal(c.list().length,0);
  const {id}=c.create({...spec,reviewTimeoutSeconds:90});
  await c.run(id);assert.match(c.read(id).tasks[0].result,/90 秒/);
  assert.equal(c.command(id,'retry').tasks[0].timeoutSeconds,90);
});
test('确认超时才可人工重试，不重复发起，不切模型，不接受部分结果',async t=>{
  let calls=0;
  const c=setup(t,{async review(){calls++;return {status:'timeout',error:'Exceeded 600s; the child process tree was terminated',reply:'未完成'}}});
  const {id}=c.create(spec);
  await c.run(id);
  const failed=c.view(await c.run(id)).tasks[0];
  assert.equal(calls,1);assert.equal(failed.state,'failed');assert.equal(failed.active,false);
  assert.match(failed.result,/600 秒/);assert.doesNotMatch(failed.result,/未完成/);
  const retry=c.command(id,'retry').tasks[0];
  assert.equal(retry.model,failed.model);assert.equal(retry.timeoutSeconds,900);
  assert.equal(calls,1);assert.equal(outerWaitMs(900),960000);
});
test('旧版 180 秒失败卡只转换显示，重试旧长稿采用新限时',t=>{
  const c=setup(t),{id}=c.create(spec);
  c.change(id,(_,a)=>{delete a.timeoutSeconds;a.result=legacy;a.state='failed'});
  const shown=c.view(c.read(id)).tasks[0];
  assert.match(shown.result,/180 秒/);assert.equal(c.read(id).tasks[0].result,legacy);
  assert.equal(c.command(id,'retry').tasks[0].timeoutSeconds,600);
});
test('反重力主控的 Codex 原生请求同步限时，超期仍需可信回执',t=>{
  const c=setup(t);
  const {id}=c.create({...spec,prompt:'请 Codex 复核完整口播',host:'antigravity'});
  const req=c.nativeReview(id).dispatch.arguments;
  assert.equal(req.timeout,600);
  c.change(id,(_,a)=>{a.started=past(670)});
  assert.equal(c.view(c.read(id)).phase,'待核对原调用');
  assert.throws(()=>c.recoverReview(id));
  assert.throws(()=>c.command(id,'retry'));
  const receipt={...req,status:'timeout',agent:'codex',thread_id:randomUUID()};
  assert.equal(c.receiveReview(id,receipt).tasks[0].state,'failed');
  assert.equal(c.command(id,'retry').tasks[0].timeoutSeconds,900);
  assert.throws(()=>c.receiveReview(id,receipt));
});
test('外层退出后，等待期内、PID 存活或证据不全都不释放原调用',async t=>{
  let busy=true;
  const c=setup(t,{workersBusy:()=>busy,async review(...args){args.at(-1)(9876);throw Error('模拟断线')}});
  const {id}=c.create(spec);await c.run(id);
  const started=c.read(id).tasks[0];
  assert.equal(started.state,'unknown');assert.equal(started.bridgePid,9876);
  assert.throws(()=>c.recoverReview(id),/等待/);
  c.change(id,(_,a)=>{a.started=past(670)});
  assert.throws(()=>c.recoverReview(id),/进程/);assert.throws(()=>c.command(id,'retry'));
  busy=false;
  c.change(id,(_,a)=>{delete a.worker});
  assert.throws(()=>c.recoverReview(id),/身份/);
  c.change(id,(_,a)=>{a.worker=12345});
  assert.equal(c.recoverReview(id).tasks[0].state,'failed');
  assert.throws(()=>c.settle(id,started.call,{status:'success',reply:'迟到'}));
});
test('长文本 DS 内外限时一致，等待期内不误恢复',async t=>{
  let inner;
  const c=setup(t,{async ds(name,args){inner=args.timeout_seconds;throw Error('模拟断线')}});
  const {id}=c.create({...spec,host:'antigravity',prompt:'只用 DS 复核',ds:true,
    textReview:true,reviewTask:'',dsTask:'文本'.repeat(400)});
  c.command(id,'allow');await c.run(id);
  assert.equal(inner,300);assert.equal(textWaitMs(inner),360000);
  c.change(id,(_,a)=>{a.started=past(250)});
  await assert.rejects(c.recoverText(id),/等待期/);
  assert.equal(c.read(id).tasks[0].state,'unknown');
});
test('空白、非文本和超长回执都不能伪装成完整稿件',async t=>{
  let value;
  const c=setup(t,{async review(){return {status:'success',reply:value}}});
  for(value of ['  ',{},'字'.repeat(32769)]){
    const {id}=c.create(spec);
    const r=await c.run(id);assert.equal(r.tasks[0].state,'failed');assert.ok(!r.tasks[0].call);
  }
});
test('本地子进程模拟 181 秒回执、异常退出、破损 JSON 和启动失败',async()=>{
  const fake=script=>runReview(process.execPath,['-e',script],{timeout_seconds:600});
  const res=await fake('process.stdin.on("data",b=>console.log(JSON.stringify({status:"success",reply:JSON.parse(b).timeout_seconds+"s",elapsed_seconds:181})))');
  assert.deepEqual(res,{status:'success',reply:'600s',elapsed_seconds:181});
  for(const script of ['process.exit(1)','console.log("{")','console.log("null")'])
    assert.equal((await fake(script)).status,'interrupted');
  await assert.rejects(runReview('trio-nonexistent-'+randomUUID(),[],{timeout_seconds:300}),e=>e.rejected===true);
});
test('进度信号仅用于受监测的交付轮，子进程退出后保留最终回执',async()=>{
  const updates=[];
  const script='process.stdin.resume();console.error("noise");console.error("trio-progress {");'+
    'console.error(\'trio-progress {"file":"out.txt","kind":"written","elapsed":840,"deadline":1440}\');'+
    'console.log(\'{"status":"success","reply":"ok"}\')';
  for(const watch of [undefined,{limit:2700,files:['out.txt']}]){
    const res=await runReview(process.execPath,['-e',script],{timeout_seconds:900,watch},null,v=>updates.push(v));
    assert.equal(res.reply,'ok');
    assert.equal(updates.length,watch?1:0);
  }
  assert.equal(updates[0].deadline,1440);
  assert.equal(outerWaitMs(2700),2760000);
});
test('中文模块回执转义后超过 2 MiB 仍能完整交回',async()=>{
  const script=String.raw`process.stdin.resume();console.log('{"status":"success","reply":"'+'\\u4e00'.repeat(360000)+'"}')`;
  const res=await runReview(process.execPath,['-e',script],{round:2,timeout_seconds:900});
  assert.equal(res.status,'success');
  assert.equal(res.reply.length,360000);
  assert.equal(res.reply.at(-1),'一');
});
