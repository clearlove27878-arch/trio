import {Core} from './core.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {installation} from './adapters.mjs';
import {loadCatalog} from './planner/catalog.mjs';
import {plan} from './planner/models.mjs';

const [op='list',id,extra,value,version]=process.argv.slice(2);
const file=path.join(import.meta.dirname,'.local',process.env.TRIO_TEST_UI==='1'?'isolated-ui-test.db':'trio.db');
let core;
const read=()=>JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/,''));
async function signal(name,accepted){
  if(process.env.TRIO_TEST_UI==='1')return false;
  const target=path.join(path.dirname(file),name+'.wake');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(target,'',{flag:'wx'});
  try{
    const until=Date.now()+3500;
    do{
      await delay(50);
      if(!fs.existsSync(target)&&(!accepted||accepted()))return true;
    }while(Date.now()<until);
    return false;
  }finally{fs.rmSync(target,{force:true})}
}
async function openPanel(){
  const exe=path.join(import.meta.dirname,'Trio.exe');if(!fs.existsSync(exe))throw Error('需先运行 build.ps1');
  if(process.env.ANTIGRAVITY_SOURCE_METADATA){
    const opened=await signal('open-'+randomUUID());
    return opened?{opened:true,via:'sidecar'}:{opened:false,error:'反重力入口未确认打开，请点击顶部 Trio 按钮'};
  }
  const panel=spawn(exe,[],{stdio:'ignore',detached:true});panel.unref();
  return {opened:true,via:'desktop'};
}
function antigravityId(){
  const m=JSON.parse(process.env.ANTIGRAVITY_SOURCE_METADATA||'{}');
  const ids=[m.rootConversationId,m.conversationId,m.tool?.conversationId].filter(i=>i!==undefined);
  if(!ids.length||ids.some(i=>typeof i!=='string'||!i.trim()||i!==ids[0]))throw Error('需由反重力原主会话执行');
  return ids[0];
}
function mainOnly(r){
  if(process.env.CODEX_ANTIGRAVITY_BRIDGE_DEPTH!==undefined && process.env.CODEX_ANTIGRAVITY_BRIDGE_DEPTH!=='0')throw Error('禁止代理嵌套委派');
  if(r.host==='codex'&&process.env.CODEX_THREAD_ID!==r.thread)throw Error('需由对应的 Codex 主线程执行');
  if(r.host==='antigravity'&&antigravityId()!==r.thread)throw Error('需由反重力原主会话执行');
}
async function dispatch(id,waitMs){
  const r=core.read(id),t=r.tasks.find(x=>x.state!=='done');
  if(r.host==='antigravity'&&t?.id==='review'&&t.owner==='codex'&&t.state==='ready'){
    const request=core.nativeReview(id);
    // A short-lived terminal cannot own the background process. Leave the
    // independent step ready for foreground run if the desktop is unavailable.
    if(request.tasks.some(x=>x.owner==='deepseek'&&!x.needs.length&&x.state==='ready')&&
       (request.grant!=='ask'||waitMs>0)&&request.grant!=='off'){
      const session=request.dispatch.arguments.session_id;
      let key;
      try{
        key=core.offer(id,session,waitMs);
        if(!await signal('read-'+id+'-'+key,()=>!core.read(id).relay))throw Error('missing acknowledgement');
        request.parallelVia='sidecar';
      }catch{
        if(key)core.withdraw(id,key);
        request.parallelError='桌面入口未确认接收，先核对 show，原生回执交回后在原线程执行 run';
      }
    }
    return {...request,...core.view(core.read(id))};
  }
  return core.view(await core.run(id,{waitMs}));
}
async function command(){
  if(op==='models'){
    if(id&&!['refresh','offline'].includes(id))throw Error('只支持 models、models offline 或 models refresh');
    const offline=id==='offline'||process.env.TRIO_MODELS_OFFLINE==='1'||process.env.TRIO_TEST_UI==='1';
    if(offline&&id==='refresh')throw Error('离线模式禁止主动刷新');
    return loadCatalog({refresh:id==='refresh',offline});
  }
  if(op==='preview'){
    const spec=read();
    return plan(spec,loadCatalog({offline:true,agent:spec.host==='antigravity'?'codex':'antigravity'}));
  }
  if(op==='open')return openPanel();
  core=new Core(file);
  if(op==='doctor'){
    const checks=installation();
    checks.database=core.db.prepare('PRAGMA quick_check').get().quick_check==='ok';
    const rooms=core.list().filter(r=>!r.archived).map(r=>core.view(r));
    const active=rooms.flatMap(r=>r.tasks.filter(t=>t.active).map(t=>({
      id:r.id,phase:r.phase,owner:t.owner,stage:t.stage,observation:t.observation
    })));
    const incomplete=rooms.filter(r=>r.usageMissing).map(r=>({id:r.id,missing:r.usageMissing}));
    return {ok:Object.values(checks).every(Boolean),checks,active,incomplete,
      finished:rooms.filter(r=>r.phase==='已验收').length,rooms:rooms.length};
  }
  if(op==='list')return core.list().filter(r=>!r.archived).map(r=>({id:r.id,title:r.title,host:r.host,phase:core.view(r).phase,rev:r.rev}));
  if(op==='panel')return core.panel(id,extra,value);
  if(op==='create'||op==='start'){
    const spec=read();
    if(spec.host==='antigravity')spec.thread??=antigravityId();
    if(op==='start')mainOnly({host:spec.host??'codex',thread:spec.thread??process.env.CODEX_THREAD_ID});
    const room=core.create(spec);
    if(op==='create')return core.view(room);
    const panel=await openPanel();
    return {...await dispatch(room.id,120000),panel};
  }
  const r=core.read(id);
  if(op==='show')return core.view(r);
  if(op==='desktop-read'){
    if(r.archived||!extra||process.env.TRIO_TEST_UI==='1')throw Error('并行请求不可用');
    await core.receiveTicket(id,extra);
    return {completed:true};
  }
  // Like poll, this can only reconcile an existing call. It never retries or grants.
  if(op==='recover-text'&&!r.archived)return core.view(await core.recoverText(id));
  if(['run','follow','note','approve-plan','done','attach','retry','archive','receive-review','recover','alongside'].includes(op))mainOnly(r);
  if(op==='archive')return core.view(core.change(id,s=>{if(s.tasks.some(t=>t.call)||s.events.length>2)throw Error('仅归档未执行的草稿');s.archived=true}));
  if(r.archived)throw Error('已归档');
  if(op==='alongside'){
    if(r.host!=='antigravity'||!/^trio_[a-f0-9-]{36}$/.test(extra))throw Error('需由原生评审发起');
    return core.view(await core.alongside(id,extra,{waitMs:value==='120000'?120000:0}));
  }
  if(op==='retry')return core.view(core.command(id,op));
  if(op==='note')return core.view(core.command(id,op,read()));
  if(op==='run'||op==='follow')return dispatch(id,op==='follow'?120000:0);
  if(op==='receive-review')return core.view(core.receiveReview(id,read()));
  if(op==='recover'&&r.tasks.some(t=>t.id==='text'&&t.call))return core.view(await core.recoverText(id));
  if(op==='recover'&&r.tasks.some(t=>t.id==='build'&&t.call))return core.view(await core.recover(id));
  if(op==='recover')return core.view(core.change(id,(s,t)=>{
    if(t?.id!=='review'||t.job||t.native||t.state!=='unknown'||!s.events.at(-1)?.msg.startsWith('桥接无法启动 · '))throw Error('无可确认启动失败的审阅，禁止重派');
    t.call=null;t.state='failed';t.result='审阅桥接进程未启动';s.updated=new Date().toISOString();
    s.events.push({at:s.updated,actor:s.host,msg:'已核对进程创建失败，允许重试只读审阅'});
  }));
  if(op==='poll')return core.view(await core.poll(id));
  if(op==='approve-plan')return core.view(core.command(id,op,{digest:extra}));
  if(op==='done')return core.view(core.command(id,op,{task:extra,note:value}));
  if(op==='attach')return core.view(core.attach(id,extra));
  if(!['assign','handover','allow','auto','stop','remember','forget'].includes(op))throw Error('不支持的操作');
  const expected=version?Number(version):undefined;
  const next=core.command(id,op,{task:extra,owner:value},expected);
  if(op==='stop'&&next.tasks.some(t=>t.state==='stopping'&&t.job))return core.view(await core.poll(id));
  return core.view(next);
}
try{console.log(JSON.stringify(await command()))}catch(e){console.log(JSON.stringify({error:e.message}));process.exitCode=1}finally{core?.close()}
