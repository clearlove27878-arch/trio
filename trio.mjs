import {Core} from './core.mjs';
import {readArtifact} from './module-files.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {installation,codexConsent,readiness} from './adapters.mjs';
import {loadCatalog} from './planner/catalog.mjs';
import {plan} from './planner/models.mjs';

const [op='list',id,extra,value,version]=process.argv.slice(2);
// Opt in only on operations where the final argument cannot be user-supplied text.
const format=['create','start'].includes(op)?id:
  ['show','next','follow','run','revise','receive-review'].includes(op)?extra:
  op==='done'&&extra==='accept'?version:undefined;
function compactModule(room){
  const {id,phase,rev,host,dispatch,awaitingReview,awaitingMcp,panel}=room;
  const tasks=room.tasks.map(t=>{
    if(t.id!=='module')return t;
    const {turns,brief,feedback,changes,artifacts,outputRoot,reused,edited,result,...step}=t;
    step.completedTurns=turns?.filter(x=>x.status==='success').length??0;
    // A revision still carries the previous inventory until it is delivered.
    // Never echo that inventory as current or truncate a text result or error.
    if(t.state==='done'&&t.owner!==host&&artifacts?.length&&outputRoot){
      if(op!=='done')Object.assign(step,{outputRoot,artifacts,reused,edited});
      step.result=result?.split('\n',1)[0];
    }else if(result)step.result=result;
    return step;
  });
  return {id,phase,rev,host,tasks,dispatch,awaitingReview,awaitingMcp,panel};
}
function output(room){
  if(!room?.tasks?.some(t=>t.id==='module'))return room;
  if(format==='--compact')return compactModule(room);
  if(format!=='--brief')return room;
  const {events,attempts,estimate,...summary}=room;
  return {...summary,lastEvent:events?.at(-1),tasks:room.tasks.map(t=>{
    if(t.id!=='module')return t;
    const {turns,...step}=t;
    return {...step,completedTurns:turns?.filter(x=>x.status==='success').length??0};
  })};
}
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
  if(r.host==='antigravity'&&['review','module'].includes(t?.id)&&t.owner==='codex'&&t.state==='ready'){
    const request=await core.scheduledNative(id);
    if(!request.dispatch)return request;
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
    if((spec.host??'codex')==='codex'&&!codexConsent(spec.thread??process.env.CODEX_THREAD_ID))spec.ds=false;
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
    return {ok:Object.values(checks).every(Boolean),checks,readiness:readiness(),active,incomplete,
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
    const panel=spec.openPanel===true?await openPanel():{opened:false};
    return {...await dispatch(room.id,120000),panel};
  }
  const r=core.read(id);
  if(op==='show')return core.view(r);
  if(op==='artifact')return readArtifact(r,core.store,extra,value);
  if(op==='desktop-read'){
    if(r.archived||!extra||process.env.TRIO_TEST_UI==='1')throw Error('并行请求不可用');
    await core.receiveTicket(id,extra);
    return {completed:true};
  }
  // Like poll, this can only reconcile an existing call. It never retries or grants.
  if(op==='recover-text'&&!r.archived)return core.view(await core.recoverText(id));
  if(['run','follow','next','revise','note','approve-plan','done','attach','retry','archive','receive-review','recover','recover-review','alongside','fallback','receive-mcp'].includes(op))mainOnly(r);
  if(op==='archive')return core.view(core.change(id,s=>{if(s.tasks.some(t=>t.call)||s.events.length>2)throw Error('仅归档未执行的草稿');s.archived=true}));
  if(r.archived)throw Error('已归档');
  if(op==='fallback')return core.fallback(id,extra);
  if(op==='receive-mcp')return core.view(core.receiveMcp(id,extra,read()));
  if(op==='alongside'){
    if(r.host!=='antigravity'||!/^trio_[a-f0-9-]{36}$/.test(extra))throw Error('需由原生评审发起');
    return core.view(await core.alongside(id,extra,{waitMs:value==='120000'?120000:0}));
  }
  if(op==='revise')return core.view(core.command(id,op,read()));
  if(op==='next'){
    const task=r.tasks.find(t=>t.state!=='done');
    if(task?.id!=='module'||task.owner===r.host||task.call||task.state!=='ready')throw Error('没有待执行的对端模块轮次');
    if(r.host==='antigravity')return dispatch(id,0);
    return core.view(await core.step(id,'module'));
  }
  if(op==='retry')return core.view(core.command(id,op));
  if(op==='note')return core.view(core.command(id,op,read()));
  if(op==='run'||op==='follow')return dispatch(id,op==='follow'?120000:0);
  if(op==='receive-review')return core.view(core.receiveReview(id,read()));
  if(op==='recover-review')return core.view(core.recoverReview(id));
  if(op==='recover'&&r.tasks.some(t=>t.id==='module'&&t.native))throw Error('请在原反重力主会话用 receive-review 交回原始回执，不要重新派发');
  if(op==='recover'&&r.tasks.some(t=>t.id==='module'&&t.call))return core.view(core.recoverReview(id));
  if(op==='recover'&&r.tasks.some(t=>t.id==='text'&&t.call))return core.view(await core.recoverText(id));
  if(op==='recover'&&r.tasks.some(t=>t.id==='build'&&t.call))return core.view(await core.recover(id));
  if(op==='recover'&&r.tasks.some(t=>['review','module'].includes(t.id)&&t.call&&t.worker))return core.view(core.recoverReview(id));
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
try{console.log(JSON.stringify(output(await command())))}catch(e){console.log(JSON.stringify({error:e.message}));process.exitCode=1}finally{core?.close()}
