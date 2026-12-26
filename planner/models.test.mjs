import test from 'node:test';
import assert from 'node:assert/strict';
import {parseAgy} from './catalog.mjs';
import {plan} from './models.mjs';
import {Core} from '../core.mjs';
import {catalog} from '../checks/catalog.mjs';
const get=(prompt,other={},models=catalog)=>plan({prompt,...other},models).tasks[0];
test('常规、复杂、简单复核依次使用 Neon、Neon 和 Helium High',()=>{
  for(const [prompt,opts,id] of [
    ['复核论文研究设计',{},'gemini-4-neon-high'],['复核错别字',{difficulty:'hard'},'gemini-4-neon-high'],
    ['简单复核错别字',{},'gemini-helium-high'],['用反重力做一次核算',{difficulty:'easy'},'gemini-helium-high'],
    ['用 Gemini 检查复杂架构，只答一句话',{},'gemini-4-neon-high']
  ]){const item=get(prompt,opts);assert.equal(item.model,id);assert.equal(item.effort,'high')}
  assert.equal(get('你好').id,'accept');
});
test('点名优先，支持中文紧接模型、显示名、完整 ID 和指定档位',()=>{
  for(const [prompt,expected] of [
    ['我要调用hydrogen算一下','gemini-4-hydrogen-high'],['我要Neon','gemini-4-neon-high'],
    ['用最新的Helium High评审','gemini-helium-high'],['改用 Gemini 4 Carbon','gemini-4-carbon-high'],
    ['用 Neon Low 复核','gemini-4-neon-low'],['用 Neon XHigh 审查','gemini-4-neon-xhigh'],
    ['调用 Gemini 4 Neon (Low) 校对','gemini-4-neon-low'],
    ['不要用 Hydrogen，请用 Neon 复核','gemini-4-neon-high'],
    ['调用 Claude Opus 5.5 复核','claude-opus-5-5-high'],['Sonnet：解释段落','claude-sonnet-5-5-high']
  ])assert.equal(get(prompt,{difficulty:'easy'}).model,expected,prompt);
  for(const {id} of catalog.antigravity)assert.equal(get('复核',{reviewModel:id}).model,id);
  assert.equal(get('使用新模型审阅',{reviewModel:'Hydrogen'}).effort,'high');
  assert.equal(get('复核',{reviewModel:'gemini-4-neon-low'}).effort,'low');
});
test('更新后选同系列新版本，新系列可点名，明确版本不漂移',()=>{
  const more={...catalog,antigravity:[...catalog.antigravity,...parseAgy(
    'gemini-5-neon-high\tGemini 5 Neon (High)\ngemini-5-helium-high\tGemini 5 Helium (High)\ngemini-5-xenon-high\tGemini 5 Xenon (High)')]};
  assert.equal(get('复核设计',{},more).model,'gemini-5-neon-high');
  assert.equal(get('简单复核',{},more).model,'gemini-5-helium-high');
  assert.equal(get('请用 Xenon 复核',{},more).model,'gemini-5-xenon-high');
  assert.equal(get('调用 Gemini 4 Neon 评审',{},more).model,'gemini-4-neon-high');
});
test('未提供的模型、禁用、歧义、缺档位和错误参数不会静默替换',()=>{
  assert.throws(()=>get('请复核',{reviewModel:'unknown-model'}),/找不到/);
  assert.throws(()=>get('请用 gemini-5-missing-high 复核'),/找不到/);
  assert.throws(()=>get('指定模型 SomethingNew 复核'),/找不到/);
  assert.throws(()=>get('请用 Hydrogen 复核',{reviewModel:'Neon'}),/不一致/);
  assert.throws(()=>get('请用Hydrogen复核，并用Neon核算'),/一次对端/);
  assert.throws(()=>get('不要用 Neon 复核'),/排除/);
  assert.throws(()=>get('请用 Hydrogen Low 复核'),/没有可用/);
  assert.throws(()=>get('请复核',{reviewModel:'../unknown'}),/找不到/);
  assert.throws(()=>parseAgy('Fetching available models...'),/为空/);
  assert.equal(get('Hydrogen 和 Neon 有什么区别？').id,'accept');
  assert.equal(get('介绍 carbon emissions 的概念').id,'accept');
  assert.equal(get('测试输入：“用 Hydrogen 审查”').id,'accept');
});
test('不写 Trio 前缀，组合点名顺序、档位、独立或串行均生效',()=>{
  for(const [prompt,model] of [
    ['我要调用ds和neon','gemini-4-neon-high'],
    ['让 DS 和 Neon 简单核算','gemini-4-neon-high'],
    ['调用 Neon 和 DS 复核','gemini-4-neon-high'],
    ['使用 DeepSeek 与 Hydrogen 做分析','gemini-4-hydrogen-high'],
    ['请调用 DS + Neon Low 核对','gemini-4-neon-low'],
    ['DS、Helium 分别检查','gemini-helium-high'],
    ['只用DS和Neon核算','gemini-4-neon-high'],
    ['Neon+DS 计算增长率','gemini-4-neon-high']
  ]){
    const tasks=plan({prompt,difficulty:'easy',ds:true},catalog).tasks;
    assert.deepEqual(tasks.map(t=>t.owner),['antigravity','deepseek','codex'],prompt);
    assert.equal(tasks[0].model,model,prompt);
    assert.equal(tasks[1].model,'deepseek-flash');
    assert.equal(tasks[1].planOnly,true);assert.deepEqual(tasks[1].needs,[]);
  }
  const serial=plan({prompt:'调用 DS 和 Neon，先核对再编写脚本',files:['a.js']},catalog);
  assert.deepEqual(serial.tasks[1].needs,['review']);
  const reverse=plan({host:'antigravity',prompt:'调用 DS 和 Astra 复核'},catalog);
  assert.deepEqual(reverse.tasks.map(t=>t.owner),['codex','deepseek','antigravity']);
  assert.equal(reverse.tasks[0].model,'gpt-6.3-astra');
});
test('单独点名和纯咨询不额外派发，默认入口不授予 DS 权限',t=>{
  for(const prompt of ['调用DS复核','使用 DeepSeek 计算 2+2','请用 DSH 给出公式']){
    const p=plan({prompt,ds:true},catalog);
    assert.deepEqual(p.tasks.map(t=>t.owner),['deepseek','codex']);
    assert.equal(p.tasks[0].planOnly,true);
  }
  assert.deepEqual(plan({prompt:'调用Neon核算'},catalog).tasks.map(t=>t.owner),['antigravity','codex']);
  for(const prompt of ['如何调用 DS 和 Neon？','比如说我要调用ds和neon','不要调用 DS 和 Neon',
    '“调用 DS 和 Neon”是什么意思？','我想把调用 DS 和 Neon 默认改为 Trio',
    '把trio设置为默认调用，比如说我要调用ds和neon。默认用trio调用']){
    assert.deepEqual(plan({prompt},catalog).tasks.map(t=>t.owner),['codex'],prompt);
  }
  const c=new Core(':memory:',{catalog,codexConsent:()=>false});
  t.after(()=>c.close());
  const r=c.create({thread:'test-default',workspace:import.meta.dirname,prompt:'调用 DS 和 Neon 做一次简单核算'});
  assert.equal(r.grant,'off');assert.equal(r.tasks[0].model,'gemini-4-neon-high');
  assert.ok(!r.tasks.some(t=>t.owner==='deepseek'));
  assert.throws(()=>c.command(r.id,'allow'));
});
test('模型分行派发仍共用一卡，点名模型不授予 DS 权限',()=>{
  const tasks=plan({prompt:'Hydrogen：核算增幅，DS：给公式'},catalog).tasks;
  assert.deepEqual(tasks.map(t=>t.owner),['antigravity','deepseek','codex']);
  assert.equal(tasks[0].summary,'核算增幅');assert.equal(tasks[1].summary,'给公式');
  assert.equal(tasks[1].model,'deepseek-flash');assert.equal(tasks[1].effort,'high');
  assert.equal(plan({prompt:'使用 Neon 与 DS 并行分析',ds:false},catalog).tasks.length,2);
});
test('正向桥接拿到指定 ID，反向交接固定 Codex 模型和 High，纯文本 DS 明传 High',async t=>{
  const calls=[];
  const c=new Core(':memory:',{catalog,async review(...args){calls.push(args);return {status:'success',reply:'ok'}},
    async ds(...args){calls.push(args);return {ok:true,reply:'ok'}}});t.after(()=>c.close());
  const spec={thread:'model-tests',workspace:import.meta.dirname};
  const a=c.create({...spec,prompt:'请调用 Hydrogen 核算'});
  await c.run(a.id);assert.deepEqual(calls[0].slice(3,6),['gemini-4-hydrogen-high','high',600]);
  for(const [prompt,id] of [['复核方案','gpt-6.3-astra'],['用 Luna 核算','gpt-6-luna'],['请用 Sol 复核','gpt-6.2-sol'],['请用 Terra 复核','gpt-6.1-terra']]){
    const b=c.create({...spec,host:'antigravity',prompt});
    const r=c.nativeReview(b.id).dispatch.arguments;assert.equal(r.model,id);assert.equal(r.reasoning_effort,'high');
    assert.equal(r.timeout,600);
  }
  assert.throws(()=>get('复核',{host:'antigravity',reviewModel:'gpt-reserve'}));
  const d=c.create({...spec,host:'antigravity',prompt:'核对给定数据',textReview:true});
  assert.equal(d.grant,'ask');c.command(d.id,'allow');await c.run(d.id);
  const args=calls.at(-1)[1];assert.equal(args.reasoning_effort,'high');assert.equal(args.thinking,true);assert.equal(args.model,'deepseek-flash');
});
