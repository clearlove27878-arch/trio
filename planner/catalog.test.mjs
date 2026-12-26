import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadCatalog,parseAgy,parseCodex} from './catalog.mjs';
import {plan} from './models.mjs';
import {catalog} from '../checks/catalog.mjs';

const hour=3600000,base=Date.now()-10*hour;
function scenario(t,seed=true){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'trio-catalog-'));
  const file=path.join(dir,'models.json');
  if(seed)fs.writeFileSync(file,JSON.stringify({checked:base,models:catalog.antigravity}));
  t.after(()=>{for(const name of fs.readdirSync(dir))fs.unlinkSync(path.join(dir,name));fs.rmdirSync(dir)});
  const calls=[];
  const read=(opts={})=>loadCatalog({agent:'antigravity',file,now:base+6*hour,
    fetch(){calls.push('query');return catalog.antigravity},...opts});
  return {file,read,calls};
}
test('六小时按需刷新，离线查询和反向主控不触发 agy',t=>{
  const {read,calls,file}=scenario(t);
  const before=fs.readFileSync(file,'utf8');
  read({now:base+6*hour-1});read({offline:true});read({agent:'codex'});
  assert.equal(calls.length,0);assert.equal(fs.readFileSync(file,'utf8'),before);
  read();read();assert.equal(calls.length,1);
  read({refresh:true});assert.equal(calls.length,2);
  assert.deepEqual(fs.readdirSync(path.dirname(file)),['models.json']);
});
test('网络异常保留旧数据，十五分钟内抑制重复尝试，手动刷新可重试',t=>{
  const {read,calls}=scenario(t);
  const fail=()=>{calls.push('failed');throw Error('offline')};
  const first=read({fetch:fail});
  assert.equal(first.checked,base);assert.ok(first.warning);
  assert.deepEqual(first.antigravity,catalog.antigravity);
  read({now:base+6*hour+899999});assert.equal(calls.length,1);
  read({now:base+6*hour+900000});assert.equal(calls.length,2);
  assert.throws(()=>read({refresh:true,fetch:fail}),/无法刷新/);
  assert.equal(read({refresh:true}).warning,'');assert.equal(calls.length,4);
});
test('无可用缓存时明确失败，离线不落盘，格式异常可通过刷新恢复',t=>{
  const {read,calls,file}=scenario(t,false);
  assert.deepEqual(read({offline:true}).antigravity,[]);assert.ok(!fs.existsSync(file));
  assert.throws(()=>read({fetch(){throw Error('network')}}),/未派发/);
  assert.throws(()=>read(),/未派发/);assert.equal(calls.length,0);
  for(const bad of ['{','{"models":{}}','{"models":[null,{"id":"../bad"}]}']){
    fs.writeFileSync(file,bad);assert.deepEqual(read().antigravity,catalog.antigravity);
  }
});
test('同一时刻只允许一次查询，过期锁可恢复',t=>{
  const {read,file,calls}=scenario(t);
  const lock=file+'.lock';fs.writeFileSync(lock,'');
  assert.ok(read().warning);assert.ok(fs.existsSync(lock));assert.equal(calls.length,0);
  fs.utimesSync(lock,new Date(base),new Date(base));
  assert.equal(read().warning,'');assert.equal(calls.length,1);assert.ok(!fs.existsSync(lock));
});
// Only the injected fixture is allowed to simulate an online refresh. Preserve
// the invoking shell's offline setting for all other tests.
function simulateRefresh(t){
  for(const key of ['TRIO_MODELS_OFFLINE','TRIO_TEST_UI']){
    const saved=process.env[key];
    if(saved===undefined)continue;
    delete process.env[key];t.after(()=>{process.env[key]=saved});
  }
}
test('本地、只用 DS 和禁用反重力不触发清单查询，点名任务使用新版本',t=>{
  simulateRefresh(t);
  const {read,calls}=scenario(t);
  for(const spec of [{prompt:'你好'},{prompt:'用 DS 编写脚本',files:['a.js']},{prompt:'只用 DS 复核架构'},{prompt:'不要用 Gemini 复核架构'}]){
    const p=plan(spec,undefined,read);
    assert.ok(!p.tasks.some(v=>v.owner==='antigravity'));
    if(spec.prompt.includes('DS'))assert.equal(p.tasks[0].owner,'deepseek');
  }
  assert.equal(calls.length,0);
  const newer=parseAgy('gemini-5-neon-high\tGemini 5 Neon (High)');
  const update=o=>read({...o,fetch(){calls.push('query');return newer}});
  const task=plan({prompt:'请用 Neon 复核'},undefined,update).tasks[0];
  assert.equal(task.model,'gemini-5-neon-high');assert.equal(calls.length,1);
});
test('首次无缓存时能识别 DS 后点名的模型，只刷新清单一次',t=>{
  simulateRefresh(t);
  const {read,calls}=scenario(t,false);
  const p=plan({prompt:'调用 DS 和 Hydrogen 做简单计算'},undefined,read);
  assert.deepEqual(calls,['query']);
  assert.equal(p.tasks[0].model,'gemini-4-hydrogen-high');
  assert.equal(p.tasks[1].owner,'deepseek');
});
test('清单更新时移除点名的旧模型会停止派发',t=>{
  simulateRefresh(t);
  const {read}=scenario(t);
  const update=o=>read({...o,fetch:()=>catalog.antigravity.filter(x=>!x.id.includes('hydrogen'))});
  assert.throws(()=>plan({prompt:'用 Hydrogen 复核'},undefined,update),/找不到/);
});
test('目录兼容彩色输出、重复行、混合推理档位及隐藏条目',()=>{
  const row='gemini-4-neon-high\tGemini 4 Neon (High)';
  assert.equal(parseAgy('\x1b[36m'+row+'\x1b[0m\r\n'+row).length,1);
  const good={slug:'gpt-astra',supported_reasoning_levels:['high',null,{effort:'medium'}]};
  assert.deepEqual(parseCodex({models:[good,good,null,{slug:'gpt-hidden',visibility:'hide'},{slug:'gpt-bad',supported_reasoning_levels:{}}]}),
    [{id:'gpt-astra',name:'gpt-astra',efforts:['high','medium']}]);
});
test('预演包含反向文本复核、依赖及用量，禁用 DS 优先',()=>{
  const spec={host:'antigravity',prompt:'核对这段文字',textReview:true};
  const p=plan(spec,catalog);
  assert.deepEqual(p.tasks.map(t=>t.id),['text','accept']);
  assert.deepEqual(p.tasks.at(-1).needs,['text']);assert.ok(p.estimate.inputMax>0);
  assert.throws(()=>plan({...spec,ds:false},catalog),/授权/);
  assert.throws(()=>plan({prompt:'只用 DS 核对',reviewModel:'Neon'},catalog),/冲突/);
});
test('分别拒绝、同时拒绝与仅限主控不会跨分句误派',()=>{
  for(const prompt of ['禁用 Gemini 和 DS，审阅架构','禁用 DS 和 Gemini，复核架构','只在本地复核架构','仅限主控，批量重构脚本']){
    const p=plan({prompt,files:['a.js']},catalog);
    assert.ok(p.tasks.every(t=>t.owner==='codex'),prompt);
  }
  for(const prompt of ['仅用 DS 复核，禁用 Gemini','不使用 Gemini，请用 DS 复核','只让 DS 复核，Gemini 不要用']){
    const p=plan({prompt},catalog);
    assert.deepEqual(p.tasks.map(t=>t.owner),['deepseek','codex'],prompt);
    assert.equal(p.tasks[0].planOnly,true);
  }
  assert.deepEqual(plan({prompt:'不要用 DS，请用 Gemini 复核'},catalog).tasks.map(t=>t.owner),['antigravity','codex']);
  assert.deepEqual(plan({host:'antigravity',prompt:'禁用 Codex 和 DS，复核设计'},catalog).tasks.map(t=>t.owner),['antigravity']);
});
