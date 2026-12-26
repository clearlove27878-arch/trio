import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {Core} from '../core.mjs';
import {readArtifact,offerEdits} from '../module-files.mjs';
import {catalog} from '../checks/catalog.mjs';
import {plan} from './models.mjs';

const basic={prompt:'请反重力两轮完成简单模块，生成 result.txt',thread:'trio-module-test',files:['result.txt'],acceptance:['一行数字'],ds:false};
const body=(text='119\n',file='result.txt')=>JSON.stringify({files:[{path:file,content:text}]});
function fixture(t,extra={}){
  const workspace=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'trio-work-')));
  const db=path.join(workspace,'..',path.basename(workspace)+'-store');
  const calls=[],conversation=randomUUID();
  const api={catalog,moduleTurn:async p=>{
    calls.push(p);
    return {status:'success',conversation,resumed:p.round>1,directWrite:p.directWrite,
      reply:p.round===1?'按约定核算。':body()};
  },...extra};
  const conn=()=>new Core(path.join(db,'trio.db'),api);
  let c=conn();
  t.after(()=>{
    c.close();
    for(const root of [workspace,db])fs.rmSync(root,{recursive:true,force:true});
  });
  return {conn:()=>{c.close();return c=conn()},c,calls,workspace,api,conversation,create:(args={})=>c.create({...basic,workspace,...args}).id};
}
test('自动分配单轮、简单多轮、复杂模块，尊重限定和点名',()=>{
  const route=(prompt,extra={})=>plan({...basic,prompt,...extra},catalog).tasks[0];
  assert.equal(route(basic.prompt).model,'gemini-helium-high');
  assert.equal(route('让反重力完成一整个模块，不用 DS').id,'module');
  assert.notEqual(route('用 Gemini 生成完整报告并直接交付',{files:['报告.docx']}).id,'module');
  assert.equal(route('请重构多文件架构').id,'module');
  assert.equal(route('请重构多文件架构').model,'gemini-4-neon-high');
  assert.equal(route('请用 Hydrogen 实现模块').model,'gemini-4-hydrogen-high');
  assert.equal(route('请反重力只读复核模块').id,'review');
  for(const text of ['禁止外发，重构整个模块','仅在本地重构整个模块','请 Gemini 单轮实现简单模块','如何让 Gemini 多轮生成文件？','请 Gemini 不要修改，只给建议','不要用反重力，创建整个模块'])
    assert.notEqual(route(text).id,'module',text);
  assert.notEqual(route(basic.prompt,{files:[]}).id,'module');
  assert.notEqual(route(basic.prompt,{host:'antigravity'}).id,'module');
  assert.throws(()=>route('只读复核',{directWrite:true}));
});
test('双向工作量偏好支持不同占比，规划归属由实际分工决定',()=>{
  for(const [host,peer,phrases] of [
    ['codex','antigravity',['90%给反重力','把90%的活给反重力干','反重力承担90%的工作量，Codex负责规划并最终复核',
      '把九成工作交给 Gemini','反重力90%，Codex10%','95％ 分配给 Antigravity','60%给反重力，Codex只负责规划和最终审核']],
    ['antigravity','codex',['90% 给 Codex','Codex 负责 90% 的工作量','让 Codex 干九成的活','百分之九十交由Codex','Codex90%，反重力10%']]
  ]){
    for(const phrase of phrases){
      const p=plan({...basic,host,ds:true,prompt:phrase+'，写一份报告'},catalog);
      assert.deepEqual(p.tasks.map(x=>[x.id,x.owner]),[['module',peer],['accept',host]],phrase);
      assert.equal(p.tasks[0].effort,'high');
      assert.equal(p.tasks[0].textOnly,false,phrase);
      assert.equal(p.tasks[0].share,phrase.includes('95')?95:phrase.includes('60')?60:90);
    }
  }
  for(const prompt of ['0%给反重力','能不能把90%的活给反重力？','准确率90%给反重力作参考','反重力完成90%的样本',
    '禁止外发，90%给反重力','不要把90%的活给反重力','示例文本：“90%给反重力”','90%给Codex','文稿中写“90%给反重力”']){
    assert.ok(!plan({...basic,prompt},catalog).tasks.some(x=>x.share),prompt);
  }
  assert.throws(()=>plan({...basic,prompt:'90%给反重力，80%给Gemini'},catalog),/比例/);
  assert.throws(()=>plan({...basic,prompt:'90%给反重力',directWrite:true},catalog),/直写/);
  assert.equal(plan({...basic,prompt:'90%给反重力，Codex只审核'},catalog).tasks[0].textOnly,false);
  assert.equal(plan({...basic,prompt:'90%给反重力，使用 Hydrogen 写一份报告'},catalog).tasks[0].model,'gemini-4-hydrogen-high');
  assert.equal(plan({...basic,prompt:'反重力负责三成，只做规划'},catalog).tasks[0].share,30);
  assert.equal(plan({...basic,prompt:'反重力负责三成，只做规划'},catalog).tasks[0].textOnly,true);
});
test('分工允许对端规划，精简指令不带主控私有内容，低比例不强制整模块写入',async t=>{
  const f=fixture(t),id=f.create({prompt:'10%给反重力，主控私有内容',reviewTask:'只出提纲，规划两步'});
  const r=f.c.view(await f.c.run(id));
  assert.equal(r.phase,'待主控验收');
  assert.equal(f.calls.length,1);assert.match(f.calls[0].prompt,/约 10%/);
  assert.match(f.calls[0].prompt,/只出提纲，规划两步/);
  assert.doesNotMatch(f.calls[0].prompt,/私有内容|result\.txt/);
  assert.deepEqual(fs.readdirSync(f.workspace),[]);
});
test('执行端首轮交付、原会话返工，主控确认才验收',async t=>{
  const f=fixture(t),id=f.create({prompt:'90%给反重力，写一份报告，主控已规划好只写一段'}),run=f.api.moduleTurn;
  f.api.moduleTurn=async p=>({...await run(p),reply:body(p.round===1?'正文':'定稿')});
  const c=f.c;
  assert.throws(()=>c.command(id,'done',{task:'accept',note:'越过执行'}));
  const first=c.view(await c.run(id));
  assert.equal(first.phase,'待主控验收');
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].prompt,/主控已规划好只写一段/);
  assert.doesNotMatch(f.calls[0].prompt,/仅回一句计划/);
  assert.equal(fs.readFileSync(path.join(f.workspace,'result.txt'),'utf8'),'正文');
  c.command(id,'revise',{note:'改成定稿'});
  const m=(await c.run(id)).tasks[0];
  assert.equal(f.calls[1].conversation,f.conversation);
  assert.doesNotMatch(f.calls[1].prompt,/只写一段|90%/);
  assert.equal(fs.readFileSync(path.join(m.outputRoot,'result.txt'),'utf8'),'定稿');
  assert.equal(c.view(c.command(id,'done',{task:'accept',note:'核验文件'})).phase,'已验收');
});
test('反重力主控通过原生 Codex 桥执行并续接，拒绝假回执和重复派发',async t=>{
  const thread=randomUUID(),f=fixture(t,{reviewThread:()=>thread}),c=f.c;
  const id=f.create({host:'antigravity',prompt:'70%给 Codex，自行规划，按算式写一行数字到 result.txt'});
  const first=c.nativeReview(id).dispatch.arguments;
  assert.equal(first.mode,'review');assert.equal(first.model,'gpt-6.3-astra');
  assert.match(first.prompt,/自行规划，按算式写一行数字/);
  assert.match(first.prompt,/完整文本/);
  assert.throws(()=>c.nativeReview(id));
  const receipt={agent:'codex',mode:'review',cwd:f.workspace,session_id:first.session_id,
    thread_id:thread,status:'success',resumed:false,reply:body()};
  assert.throws(()=>c.receiveReview(id,{...receipt,thread_id:randomUUID()}));
  assert.throws(()=>c.receiveReview(id,{...receipt,session_id:'other'}));
  assert.equal(c.view(c.receiveReview(id,receipt)).phase,'待主控验收');
  assert.equal(fs.readFileSync(path.join(f.workspace,'result.txt'),'utf8'),'119\n');
  c.command(id,'revise',{note:'改为数字30'});
  const c2=f.conn(),second=c2.nativeReview(id).dispatch.arguments;
  assert.equal(second.session_id,first.session_id);
  assert.doesNotMatch(second.prompt,/按算式写一行数字/);
  assert.throws(()=>c2.receiveReview(id,receipt));
  assert.throws(()=>c2.receiveReview(id,{...receipt,resumed:true}),/重复/);
  const room=c2.receiveReview(id,{...receipt,resumed:true,reply:body('30\n')});
  assert.equal(fs.readFileSync(path.join(room.tasks[0].outputRoot,'result.txt'),'utf8'),'30\n');
  assert.equal(c2.view(c2.command(id,'done',{task:'accept',note:'独立核对'})).phase,'已验收');
  assert.equal(f.calls.length,0);
});
test('无文件、只读和二进制交付均保留主控职责，禁止越权写入',async t=>{
  for(const files of [[],['result.txt'],['报告.docx']]){
    const f=fixture(t),c=f.c,packageFile=files[0]==='报告.docx';
    const prompt='90%给反重力，'+(files[0]==='result.txt'?'只读，不改文件':'写一份简报');
    const id=f.create({files,prompt});
    const r=await c.run(id);
    assert.equal(r.tasks[0].state,'done');assert.ok(r.tasks[0].result);
    assert.match(f.calls[0].prompt,/只读，不写盘/);
    assert.deepEqual(fs.readdirSync(f.workspace),[]);
    assert.equal(r.tasks[1].id,packageFile?'package':'accept');
    if(packageFile)assert.throws(()=>c.command(id,'done',{task:'accept',note:'跳过本地制作'}));
  }
});
test('重新打开任务库后按原编号续接，只发增量，文件校验后才可验收',async t=>{
  const f=fixture(t),id=f.create();
  const first=await f.c.step(id);
  assert.equal(first.tasks[0].state,'ready');assert.equal(first.tasks[0].conversation,f.conversation);
  assert.deepEqual(fs.readdirSync(f.workspace),[]);
  const c=f.conn(),d=c.view(await c.run(id));
  assert.equal(d.phase,'待主控验收');assert.equal(d.tasks[0].turns.length,2);
  assert.equal(f.calls[1].conversation,f.conversation);assert.ok(!f.calls[1].prompt.includes(basic.prompt));
  assert.equal(f.calls[1].model,f.calls[0].model);
  assert.equal(d.tasks[0].artifacts[0].sha256,createHash('sha256').update('119\n').digest('hex'));
  const output=path.join(f.workspace,'result.txt');
  assert.equal(fs.readFileSync(output,'utf8'),'119\n');
  await c.run(id);assert.equal(f.calls.length,2);
  fs.writeFileSync(output,'人工改动');
  assert.throws(()=>c.command(id,'done',{task:'accept',note:'已核对'}),/不同/);
});
test('返工续接同一任务，已有文件保留，副本可验收',async t=>{
  const f=fixture(t),id=f.create(),c=f.c;
  await c.run(id);
  c.command(id,'revise',{note:'改为两位数'});
  const prior=f.api.moduleTurn;
  f.api.moduleTurn=async p=>({...await prior(p),reply:body('99\n')});
  const m=(await c.run(id)).tasks[0];
  assert.equal(f.calls[2].conversation,f.conversation);assert.match(f.calls[2].prompt,/两位数/);
  assert.equal(fs.readFileSync(path.join(m.outputRoot,'result.txt'),'utf8'),'99\n');
  assert.equal(fs.readFileSync(path.join(f.workspace,'result.txt'),'utf8'),'119\n');
  assert.equal(c.view(c.command(id,'done',{task:'accept',note:'已检查副本'})).phase,'已验收');
  assert.throws(()=>c.command(id,'revise',{note:'再改'}));
});
test('拒绝假续接、错会话、越界、残缺和重复回执，不会重发',async t=>{
  for(const bad of [{resumed:false},{conversation:randomUUID()},{reply:body('bad','../bad')},{reply:'{}'},{reply:'{"files":[]}'},{reply:body('')},{status:'timeout'}]){
    const f=fixture(t),id=f.create(),run=f.api.moduleTurn;
    f.api.moduleTurn=async p=>({...await run(p),...(p.round===1?{}:bad)});
    assert.equal((await f.c.run(id)).tasks[0].state,'failed');
    await f.c.run(id);assert.equal(f.calls.length,2);
    assert.deepEqual(fs.readdirSync(f.workspace),[]);
    assert.throws(()=>f.c.command(id,'done',{task:'accept',note:'不可验收'}));
  }
});
test('模块直写检查授权和真实文件，拒绝非独占目录',async t=>{
  const f=fixture(t),id=f.create({directWrite:true}),turn=f.api.moduleTurn;
  f.api.moduleTurn=async p=>p.round===1?turn(p):{status:'authorization_required'};
  const c=f.c;
  assert.equal((await c.run(id)).tasks[0].state,'failed');
  c.command(id,'retry');
  f.api.moduleTurn=async p=>{
    assert.equal(p.directWrite,true);assert.equal(p.conversation,f.conversation);
    fs.writeFileSync(path.join(f.workspace,'result.txt'),'119\n');
    return {...await turn(p),reply:'写入完成'};
  };
  assert.equal(c.view(await c.run(id)).phase,'待主控验收');
  assert.throws(()=>f.create({directWrite:true}),/独占/);
});
test('只有 Neon 长难文件模块可按进度续时，显式限时和其他任务保持原样',()=>{
  const prompt='请 Neon 重构大型复杂模块，生成 result.txt';
  const route=extra=>plan({...basic,prompt,...extra},catalog).tasks[0];
  assert.equal(route({}).progressLimit,2700);
  assert.equal(route({directWrite:true}).progressLimit,2700);
  assert.equal(route({prompt:'90%给反重力，跨文件重构大型模块'}).progressLimit,2700);
  assert.equal(route({prompt:'让 Neon 生成大型模块',difficulty:'hard'}).progressLimit,2700);
  for(const opts of [{difficulty:'easy'},{reviewTimeoutSeconds:900},{reviewTimeoutSeconds:180},
    {files:[]},{prompt:'让 Neon 做简单修改，重构大型模块'},{prompt:'请 Neon 重构一个模块'},
    {prompt:'请 Neon 生成大型模块'},{prompt:'请 Neon 生成多文件模块'},{prompt:'让 Neon 只读评审大型复杂架构'},
    {prompt:'请 Neon 跨文件生成目录模块'},{prompt:'请 Neon 重构大型复杂模块，不要自动加时'},
    {prompt:'请 Helium 重构大型复杂模块'},{prompt:'请 Hydrogen 重构大型复杂模块'},
    {prompt:'90%给 Codex，重构大型复杂模块',host:'antigravity'},
    {prompt:'90%给 Neon，重构大型复杂模块，仅返回建议',files:[]}]){
    assert.equal(route(opts).progressLimit,undefined,JSON.stringify(opts));
    assert.ok((route(opts).timeoutSeconds??0)<=900);
  }
  assert.throws(()=>route({reviewTimeoutSeconds:2700}),/900/);
});
test('规划不延时，交付进度绑定原调用，返工重新计时，已有内容不会被覆盖',async t=>{
  const f=fixture(t),id=f.create({prompt:'让 Neon 重构大型复杂模块，生成 result.txt'});
  const {c,api,conversation}=f;
  const a=await c.step(id);
  assert.equal(f.calls[0].timeout_seconds,600);assert.equal(f.calls[0].watch,undefined);
  assert.equal(a.tasks[0].round,2);
  let old;
  api.moduleTurn=async(p,_,update)=>{
    assert.equal(p.conversation,conversation);assert.equal(p.timeout_seconds,900);
    assert.deepEqual(p.watch,{files:['result.txt'],limit:2700});
    assert.equal(c.read(id).tasks[0].progress,undefined);
    const info={file:'result.txt',kind:'generating',elapsed:850,deadline:1450};
    if(old)assert.throws(()=>old(info),/本轮/);
    old=update;
    assert.throws(()=>update({...info,file:'other.txt'}),/无效/);
    assert.throws(()=>update({...info,kind:'written'}),/无效/);
    assert.throws(()=>update({...info,deadline:2700}),/无效/);
    update(info);
    const view=c.view(c.read(id));
    assert.match(view.tasks[0].title,/生成中/);
    assert.equal(view.tasks[0].progress.deadline,1450);
    assert.throws(()=>update(info),/无效/);
    return {status:'success',resumed:true,conversation,directWrite:false,reply:body('round '+p.round)};
  };
  const done=await c.run(id);
  assert.equal(done.tasks[0].turns[1].progress.deadline,1450);
  assert.throws(()=>old({}),/本轮/);
  c.command(id,'revise',{note:'更新'});
  const newer=await c.run(id);
  assert.equal(newer.tasks[0].state,'done');
  assert.equal(fs.readFileSync(path.join(f.workspace,'result.txt'),'utf8'),'round 2');
  assert.equal(fs.readFileSync(path.join(newer.tasks[0].outputRoot,'result.txt'),'utf8'),'round 3');
});
test('多文件批次原样交回，任一目标已有内容时整批另存，保留原件',async t=>{
  const f=fixture(t),prior=f.api.moduleTurn;
  const file=path.join(f.workspace,'a.txt');
  fs.writeFileSync(file,'原件');
  const id=f.create({files:['a.txt','sub/b.txt']});
  f.api.moduleTurn=async p=>p.round===1?prior(p):({...await prior(p),reply:JSON.stringify({
    files:[{path:'sub/b.txt',content:'第二个文件\n'},{path:'a.txt',content:'新版本\n'}]})});
  const m=(await f.c.run(id)).tasks[0];
  assert.equal(m.artifacts.length,2);
  assert.equal(fs.readFileSync(file,'utf8'),'原件');
  assert.ok(!fs.existsSync(path.join(f.workspace,'sub')));
  assert.equal(fs.readFileSync(path.join(m.outputRoot,'a.txt'),'utf8'),'新版本\n');
  assert.equal(fs.readFileSync(path.join(m.outputRoot,'sub/b.txt'),'utf8'),'第二个文件\n');
  assert.ok(!JSON.stringify(f.c.read(id)).includes('第二个文件'));
});
test('直写没有实际结果或额外写入非清单文件时拒绝验收',async t=>{
  for(const extra of [false,true]){
    const f=fixture(t),id=f.create({directWrite:true}),previous=f.api.moduleTurn;
    f.api.moduleTurn=async p=>{
      if(extra&&p.round===2){
        fs.writeFileSync(path.join(f.workspace,'unexpected.txt'),'xx');
        fs.writeFileSync(path.join(f.workspace,'result.txt'),'119\n');
      }
      return {...await previous(p),reply:'已完成'};
    };
    assert.equal(f.c.view(await f.c.run(id)).phase,'任务失败');
    assert.throws(()=>f.c.command(id,'done',{task:'accept',note:'失败'}));
  }
});
test('模块在交付前遇到外部占用时保留原会话，排队期间用户改动须阻止交付',async t=>{
  for(const modify of [false,true]){
    const f=fixture(t),run=f.api.moduleTurn,id=f.create();
    let blocked=false;
    f.api.moduleTurn=async p=>{
      if(p.round===2&&!blocked){
        blocked=true;
        if(modify)fs.writeFileSync(path.join(f.workspace,'result.txt'),'用户原稿');
        return {status:'delegation_blocked',error:'占用'};
      }
      return run(p);
    };
    const r=await f.c.run(id),m=r.tasks[0];
    assert.equal(m.state,modify?'failed':'done');
    assert.equal(m.turns.length,modify?1:2);
    assert.equal(m.conversation,f.conversation);
    assert.equal(f.calls.length,modify?1:2);
    if(modify){
      assert.match(m.result,/模块文件已变化/);
      assert.equal(fs.readFileSync(path.join(f.workspace,'result.txt'),'utf8'),'用户原稿');
    }else assert.equal(f.calls[1].conversation,f.conversation);
  }
});
test('断线时不重发，重叠目录锁定，进程终止后才允许接管',async t=>{
  const f=fixture(t,{workersBusy:()=>true,moduleTurn:async(_,start)=>{start(9876);throw Error('断线')}});
  const id=f.create(),other=f.create(),c=f.c;
  assert.equal(c.view(await c.run(id)).phase,'待核对原调用');
  await assert.rejects(c.run(other),/未结束/);
  assert.throws(()=>c.command(id,'handover'));
  assert.throws(()=>c.recoverReview(id),/等待/);
  c.change(id,(_,a)=>{a.started=new Date(0).toISOString()});
  assert.throws(()=>c.recoverReview(id),/进程/);
  f.api.workersBusy=()=>false;
  assert.equal(c.recoverReview(id).tasks[0].state,'failed');
  assert.equal(c.command(id,'handover').tasks[0].owner,'codex');
});
test('收到回执前目标被人工改动，拒绝交付且保留改动',async t=>{
  const f=fixture(t),prior=f.api.moduleTurn,id=f.create();
  const file=path.join(f.workspace,'result.txt');
  f.api.moduleTurn=async p=>{
    if(p.round===2)fs.writeFileSync(file,'用户修改');
    return prior(p);
  };
  const m=(await f.c.run(id)).tasks[0];
  assert.equal(m.state,'failed');assert.match(m.result,/文件已变化/);
  assert.equal(fs.readFileSync(file,'utf8'),'用户修改');
});
test('稳定提示和原模型跨进程续接，缓存按有效输入加权，未知不补零',async t=>{
  const f=fixture(t),run=f.api.moduleTurn,profile={stamp:'v1',resume:'--resume'};
  const prompt=basic.prompt+'，依据：'+'甲乙丙丁'.repeat(600);
  const id=f.create({prompt,acceptance:['一行数字','一行数字']});
  const data=[
    {input_tokens:100,cached_input_tokens:0,output_tokens:9},
    {input_tokens:900,cached_input_tokens:800,output_tokens:20,private:'discard'},
    {input_tokens:1,cached_input_tokens:2},null
  ];
  f.api.moduleTurn=async p=>({...await run(p),cliProfile:profile,usage:data[p.round-1]});
  await f.c.step(id);
  const c=f.conn();
  await c.run(id);
  for(const note of ['改为二','改为三']){
    c.command(id,'revise',{note});
    await c.run(id);
  }
  const room=c.view(c.read(id)),m=room.tasks[0];
  assert.deepEqual(m.cache,{reportedTurns:2,missingTurns:2,input:1000,cached:800,ratio:0.8});
  assert.equal(room.usage,null);assert.equal(m.turns[2].usage.cached,null);
  assert.equal(m.turns[3].usage,null);assert.equal(m.turns[0].usage.cached,0);
  assert.ok(!JSON.stringify(c.read(id)).includes('discard'));
  assert.ok(!('cliProfile' in m));
  const [first,deliver,a,b]=f.calls;
  assert.equal(first.prompt.split('一行数字').length,2);
  for(const p of [deliver,a,b]){
    assert.deepEqual(p.cliProfile,profile);
    assert.equal(p.conversation,f.conversation);
    assert.equal(p.effort,first.effort);assert.equal(p.model,first.model);
    assert.ok(!p.prompt.includes('甲乙')&&!p.prompt.includes('result.txt')&&!p.prompt.includes('一行数字'));
    assert.equal(m.turns[p.round-1].promptBytes,Buffer.byteLength(p.prompt));
    assert.ok(Buffer.byteLength(p.prompt)<Buffer.byteLength(first.prompt)/20);
  }
  assert.ok(b.prompt.startsWith(deliver.prompt));assert.equal(a.prompt.replace('改为二','改为三'),b.prompt);
  t.diagnostic('新发提示 UTF-8 字节数 '+m.turns.map(x=>x.promptBytes).join(' / '));
});
test('跨两次返工仅返回改动文件，复用上一版副本，保留工作区原件',async t=>{
  const f=fixture(t),run=f.api.moduleTurn;
  const paths=['a.txt','sub/b.txt'];
  fs.writeFileSync(path.join(f.workspace,'a.txt'),'用户原件');
  const id=f.create({files:paths}),large='内容'.repeat(12000);
  const sizes=[];
  f.api.moduleTurn=async p=>{
    const receipt=await run(p);
    if(p.round===1)return receipt;
    const reply=JSON.stringify({files:[
      p.round===3?{path:paths[0],unchanged:true}:{path:paths[0],content:p.round===2?large:'终稿'},
      p.round===4?{path:paths[1],unchanged:true}:{path:paths[1],content:p.round===2?'初稿':'修订'}
    ]});
    sizes.push(Buffer.byteLength(reply));
    return {...receipt,reply};
  };
  const initial=(await f.c.run(id)).tasks[0];
  const c=f.conn();
  c.command(id,'revise',{note:'只改 b'});
  const second=(await c.run(id)).tasks[0];
  assert.notEqual(initial.outputRoot,second.outputRoot);
  assert.deepEqual(second.reused,['a.txt']);assert.deepEqual(second.changes,['sub/b.txt']);
  assert.equal(fs.readFileSync(path.join(second.outputRoot,'a.txt'),'utf8'),large);
  c.command(id,'revise',{note:'只改 a'});
  const third=(await c.run(id)).tasks[0];
  assert.deepEqual(third.reused,['sub/b.txt']);
  assert.equal(fs.readFileSync(path.join(third.outputRoot,'sub/b.txt'),'utf8'),'修订');
  assert.equal(fs.readFileSync(path.join(f.workspace,'a.txt'),'utf8'),'用户原件');
  assert.ok(!JSON.stringify(c.read(id)).includes(large));
  assert.ok(sizes[1]<sizes[0]/100);
  assert.equal(c.view(c.command(id,'done',{task:'accept',note:'逐件核对'})).phase,'已验收');
  t.diagnostic('模拟交付 JSON 字节数 '+sizes.join(' / '));
});
test('同卡长文件小改只交精确片段，保留原件、换行和字面量，连续两次后刷新全文',async t=>{
  const f=fixture(t),run=f.api.moduleTurn,id=f.create(),file='result.txt';
  const text='\uFEFF'+('每行保持原样\r\n'.repeat(3000))+'基准 A\r\n基准 B\r\n';
  const rows=[{content:text},{edits:[{old:'基准 B',new:'新 B'},{old:'基准 A',new:'基准 B$1'}]},
    {edits:[{old:'新 B',new:'最终 B'}]},{content:'完整重发'}];
  const sizes=[];
  f.api.moduleTurn=async p=>{
    const receipt=await run(p);
    if(p.round===1)return receipt;
    const reply=JSON.stringify({files:[{path:file,...rows[p.round-2]}]});
    sizes.push(Buffer.byteLength(reply));
    return {...receipt,reply};
  };
  const original=(await f.c.run(id)).tasks[0],c=f.conn();
  for(const [i,note] of ['只改两处名称','只改第二处','只改第三处'].entries()){
    c.command(id,'revise',{note});
    const r=await c.run(id),m=r.tasks[0];
    assert.equal(m.state,'done',m.result);
    assert.equal(f.calls.at(-1).prompt.includes('"edits"'),i<2);
    assert.equal(f.calls.at(-1).conversation,original.conversation);
    assert.deepEqual(m.edited,i<2?[file]:[]);
    const data=readArtifact(r,c.store,'0',String(r.rev));
    assert.equal(data.text,i===2?'完整重发':text.replace('基准 B',i?'最终 B':'新 B').replace('基准 A',()=>'基准 B$1'));
    assert.equal(data.file,path.join(m.outputRoot,file));
    assert.equal(fs.readFileSync(path.join(f.workspace,file),'utf8'),text);
    assert.throws(()=>readArtifact(r,c.store,'0',String(r.rev-1)),/任务已变化/);
    assert.throws(()=>readArtifact(r,c.store,'../0',String(r.rev)),/找不到/);
    assert.ok(!JSON.stringify(r).includes('每行保持原样'));
    if(i===2){
      fs.writeFileSync(data.file,'修改回执');
      assert.throws(()=>readArtifact(r,c.store,'0',String(r.rev)),/已修改/);
    }
  }
  assert.ok(sizes[1]+sizes[2]<sizes[0]/100);
  t.diagnostic('长文件原交付、两次局部返工 JSON 字节 '+sizes.slice(0,3).join(' / '));
});
test('反重力主控同样能接收 Codex 修订片段，原生派发保持完整并验证会话',t=>{
  const thread=randomUUID(),f=fixture(t,{reviewThread:()=>thread}),c=f.c;
  const id=f.create({host:'antigravity',prompt:'90%给 Codex，生成文件'}),text='前言'.repeat(2000)+'结论一';
  const a=c.nativeReview(id).dispatch.arguments;
  const receipt={agent:'codex',mode:'review',cwd:f.workspace,session_id:a.session_id,thread_id:thread,status:'success'};
  c.receiveReview(id,{...receipt,resumed:false,reply:body(text)});
  c.command(id,'revise',{note:'仅改结论'});
  const b=c.nativeReview(id).dispatch.arguments;
  assert.equal(b.session_id,a.session_id);assert.match(b.prompt,/"edits"/);
  const patch=JSON.stringify({files:[{path:'result.txt',edits:[{old:'结论一',new:'结论二'}]}]});
  assert.throws(()=>c.receiveReview(id,{...receipt,thread_id:randomUUID(),resumed:true,reply:patch}));
  const m=c.receiveReview(id,{...receipt,resumed:true,reply:patch}).tasks[0];
  assert.equal(fs.readFileSync(path.join(m.outputRoot,'result.txt'),'utf8'),text.replace('结论一','结论二'));
  assert.deepEqual(m.turns[1].edited,['result.txt']);
});
test('非局部修改仍交全文，原文不唯一、片段重叠或混用格式时整批拒绝',async t=>{
  const eligible={round:3,conversation:randomUUID(),artifacts:[{bytes:8192}],feedback:'只改标题'};
  assert.ok(offerEdits(eligible));
  for(const wrong of [{round:1},{textOnly:true},{directWrite:true},{mcp:'x'},{conversation:''},
    {feedback:'重写全文，只改标题除外'},{artifacts:[{bytes:100}]}])assert.ok(!offerEdits({...eligible,...wrong}));
  const e={old:'唯一原文',new:'替换'};
  for(const bad of [{edits:[]},{edits:[{...e,old:'不存在'}]},{edits:[{...e,old:'aa'}]},
    {edits:[e,{...e,old:'一原'}]},{edits:[e],content:'冲突'},{edits:[e],unchanged:true},
    {edits:[e,{old:'替换',new:'串联'}]},{edits:[{...e,new:'唯一原文'}]}]){
    const f=fixture(t),c=f.c,run=f.api.moduleTurn,id=f.create({files:['a.txt','b.txt']});
    const text='整段'.repeat(900)+'aaa唯一原文';
    f.api.moduleTurn=async p=>{
      const receipt=await run(p);
      if(p.round===1)return receipt;
      return {...receipt,reply:JSON.stringify({files:[{path:'a.txt',content:p.round===2?'原件':'变更'},
        {path:'b.txt',...(p.round===2?{content:text}:bad)}]})};
    };
    await c.run(id);
    c.command(id,'revise',{note:'局部替换'});
    const r=await c.run(id);
    assert.equal(r.tasks[0].state,'failed');assert.equal(f.calls.length,3);
    assert.equal(fs.readFileSync(path.join(f.workspace,'a.txt'),'utf8'),'原件');
    assert.equal(fs.readFileSync(path.join(f.workspace,'b.txt'),'utf8'),text);
    assert.ok(!fs.readdirSync(c.store).some(p=>p.startsWith('delivery-')));
    assert.throws(()=>readArtifact(r,c.store,'0',String(r.rev)),/任务已变化/);
  }
});
test('拒绝跨版本误用、混合字段和返工期间被篡改的暂存副本',async t=>{
  for(const when of ['initial','before','during','mixed','all']){
    const f=fixture(t),c=f.c,run=f.api.moduleTurn;
    fs.writeFileSync(path.join(f.workspace,'a.txt'),'旧');
    const id=f.create({files:['a.txt','b.txt']});
    let staged;
    f.api.moduleTurn=async p=>{
      const receipt=await run(p);
      if(p.round===1)return receipt;
      if(when==='during'&&p.round===3)fs.writeFileSync(staged,'改');
      const reuse=p.round===3||when==='initial';
      return {...receipt,reply:JSON.stringify({files:[
        {path:'a.txt',...(reuse?{unchanged:true}:{}),...(!reuse||when==='mixed'?{content:'A'}:{})},
        {path:'b.txt',...(reuse&&when==='all'?{unchanged:true}:{content:'B'})}
      ]})};
    };
    const first=(await c.run(id)).tasks[0];
    if(when==='initial'){assert.equal(first.state,'failed');continue}
    staged=path.join(first.outputRoot,'a.txt');
    c.command(id,'revise',{note:'仅改 b'});
    if(when==='before'){
      fs.writeFileSync(staged,'改');await assert.rejects(c.run(id),/不同/);
      assert.equal(f.calls.length,2);
    }else assert.equal((await c.run(id)).tasks[0].state,'failed');
    assert.equal(fs.readFileSync(path.join(f.workspace,'a.txt'),'utf8'),'旧');
  }
});
test('反重力 CLI 版本变化、会话身份和用量协议离线回归',t=>{
  const py=process.platform==='win32'?path.join(os.homedir(),'AppData','Local','CodexAntigravityBridge','.venv','Scripts','python.exe'):'python3';
  if(process.platform==='win32'&&!fs.existsSync(py))return t.skip('未安装反重力桥接 Python，可单独运行 checks/module_turn_test.py');
  const result=spawnSync(py,['-I','-B',path.join(import.meta.dirname,'..','checks','module_turn_test.py')],{
    windowsHide:true,timeout:15000,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr||result.error?.message);
});
test('静默 start 不打开面板、不需要启动子进程',async t=>{
  const f=fixture(t),src=path.resolve(import.meta.dirname,'..');
  for(const name of ['planner','core.mjs','adapters.mjs','trio.mjs','module-files.mjs']){
    fs.cpSync(path.join(src,name),path.join(f.workspace,name),{recursive:true});
  }
  const run=spawnSync(process.execPath,['--no-warnings','--permission','--allow-fs-read='+f.workspace,'--allow-fs-write='+f.workspace,'trio.mjs','start'],
    {cwd:f.workspace,env:{...process.env,TRIO_MODELS_OFFLINE:'1'},input:JSON.stringify({prompt:'你好',workspace:f.workspace,files:[],ds:false}),encoding:'utf8'});
  assert.equal(run.status,0,run.stdout+run.stderr);
  assert.equal(JSON.parse(run.stdout).panel.opened,false);
  const c=new Core(path.join(f.workspace,'.local','trio.db'),f.api);
  try{
    const {id}=c.create({...basic,workspace:f.workspace});
    await c.run(id);
    const show=spawnSync(process.execPath,['--no-warnings','trio.mjs','show',id,'--brief'],{
      cwd:f.workspace,windowsHide:true,encoding:'utf8',env:{...process.env,TRIO_MODELS_OFFLINE:'1'}});
    assert.equal(show.status,0,show.stdout+show.stderr);
    const short=JSON.parse(show.stdout),full=c.view(c.read(id));
    assert.equal(short.phase,full.phase);
    assert.equal(short.tasks[0].completedTurns,2);
    assert.deepEqual(short.tasks[0].artifacts,full.tasks[0].artifacts);
    assert.equal(short.tasks[0].cache.ratio,null);
    assert.ok(!short.events&&!short.tasks[0].turns&&full.tasks[0].turns.length===2);
    const cli=(op,card,mode='--compact',input='')=>{
      const proc=spawnSync(process.execPath,['--no-warnings','trio.mjs',op,card,mode],{
        cwd:f.workspace,windowsHide:true,encoding:'utf8',input,env:{...process.env,TRIO_MODELS_OFFLINE:'1',
          CODEX_THREAD_ID:basic.thread,ANTIGRAVITY_SOURCE_METADATA:JSON.stringify({conversationId:basic.thread})}});
      assert.equal(proc.status,0,proc.stdout+proc.stderr);
      return JSON.parse(proc.stdout);
    };
    const compact=cli('show',id);
    assert.deepEqual(compact.tasks[0].artifacts,full.tasks[0].artifacts);
    assert.equal(compact.tasks[0].outputRoot,full.tasks[0].outputRoot);
    assert.equal(compact.tasks[0].result,full.tasks[0].result.split('\n')[0]);
    assert.deepEqual(compact.tasks[0].cache,full.tasks[0].cache);
    const oldBrief=cli('show',id,'--brief');
    assert.deepEqual(short,oldBrief);
    const note='只改第二段 '+('重要反馈'.repeat(110));
    const revised=cli('revise',id,'--compact',JSON.stringify({note}));
    assert.ok(!revised.tasks[0].artifacts&&!revised.tasks[0].outputRoot);
    assert.ok(!JSON.stringify(revised).includes('重要反馈'));
    const verbose=cli('show',id,'--brief');
    assert.equal(verbose.tasks[0].feedback,note);
    t.diagnostic('返工状态回执字节 '+[verbose,revised].map(v=>Buffer.byteLength(JSON.stringify(v))).join(' / '));
    const reverse=c.create({...basic,host:'antigravity',workspace:f.workspace,prompt:'90%给 Codex，完成指定文件'});
    const request=cli('follow',reverse.id);
    assert.equal(request.dispatch.tool,'codex_bridge/agent_codex');
    assert.ok(request.dispatch.arguments.prompt.includes('完成指定文件'));
    assert.equal(request.dispatch.arguments.session_id,request.awaitingReview.session_id);
    assert.ok(!cli('show',reverse.id).dispatch);
    const failure='原样保留的错误信息';
    const stopped=cli('receive-review',reverse.id,'--compact',JSON.stringify({agent:'codex',mode:'review',
      cwd:f.workspace,status:'failed',session_id:request.dispatch.arguments.session_id,error:failure}));
    assert.equal(stopped.tasks[0].result,failure);
    const text=c.create({...basic,workspace:f.workspace,files:[],prompt:'40%给反重力，只交文字成果'});
    const reply='首段\n第二段\n第三段';
    c.settle(text.id,c.claim(text.id).tasks[0].call,{status:'success',reply,resumed:false,directWrite:false,conversation:randomUUID()});
    assert.equal(cli('show',text.id).tasks[0].result,reply);
  }finally{c.close()}
});
