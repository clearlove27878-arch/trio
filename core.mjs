import { DatabaseSync } from 'node:sqlite';
import { createHash,randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {route,excludesDS} from './planner/router.mjs';
import {plan} from './planner/models.mjs';
import {dsDefaults} from './planner/catalog.mjs';
import * as adapters from './adapters.mjs';

const clock=()=>new Date().toISOString();
const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
const current=r=>r.tasks.find(t=>t.state!=='done');
const reviewPrompt=r=>'只读复核，禁止改文件、额外委派，简短答复。任务：'+(r.tasks.find(t=>t.id==='review')?.brief||r.prompt);
const byId=(r,key)=>r.tasks.find(t=>t.id===key);
const readyFor=(r,t)=>t.needs.every(k=>byId(r,k)?.state==='done');
const independentDS=r=>r.tasks.find(t=>t.owner==='deepseek'&&!t.needs.length&&t.state==='ready'&&!t.call&&!t.plan);
const dsBuild=r=>r.tasks.find(t=>t.id==='build'&&t.owner==='deepseek'&&t.call);
const approved=r=>['once','auto'].includes(r.grant);
const legacyInstruction='只审阅所给文字，简要回复。';
const textInstruction='直接完成给定任务，严格按指定格式只返回结果。仅在明确要求时评价文字。';
function finalText(task,reply){
  if(!/(?:只|仅)(?:需)?(?:回复|输出|返回|答)(?:一个)?数字|numbers? only/i.test(task))return reply;
  // Only strip an unambiguous answer label, never choose among several numbers.
  const m=/^(?:[^\d\n]{0,100}(?:回复|答案|结果|答|answer|result)\s*[:：]\s*)?([+-]?\d+(?:\.\d+)?%?)[。.]?$/i.exec(reply.trim());
  return m?m[1]:reply;
}
const liveText=r=>r.tasks.find(t=>t.id==='text'&&t.owner==='deepseek'&&t.call);
const overdue=t=>!!t&&Date.now()-Date.parse(t.started)>=245000;
const clean=s=>String(s??'').replace(/(?:bearer\s+|sk[-_]|(?:api[_-]?key|token|secret|password)\s*[=:]\s*)[\w.-]{6,}/gi,'[已隐藏]').slice(0,4200);
const hash=s=>createHash('sha256').update(s).digest('hex');
const contains=(p,q)=>{const rel=path.relative(p,q);return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)};
function scope(cwd,files){
  assert(Array.isArray(files)&&files.length<=80,'文件清单不合规');
  const seen=new Set();
  return files.map(f=>{
    assert(typeof f==='string'&&f.length>0&&!path.isAbsolute(f)&&!/[<>:"|?*\x00-\x1f]/.test(f),'只可指定明确的相对文件');
    const parts=f.split(/[\\/]/);
    assert(!parts.some(v=>!v||/[. ]$/.test(v)||/^(\.git|\.env(?:\..*)?|\.codex|\.ssh|\.aws|\.gemini|\.local)$/i.test(v)||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v)),'拒绝不安全路径');
    let p=cwd;
    for(const [i,part] of parts.entries()){
      p=path.join(p,part);
      const stat=fs.lstatSync(p,{throwIfNoEntry:false});
      if(!stat)continue;
      assert(!stat.isSymbolicLink()&&contains(cwd,fs.realpathSync(p)),'拒绝链接跳转');
      assert(i===parts.length-1?stat.isFile()&&stat.nlink===1:stat.isDirectory(),'请指定独立文件，不能指定目录或硬链接');
    }
    const key=parts.join('/').toLowerCase();
    assert(!seen.has(key),'文件清单有重复项');seen.add(key);
    return parts.join('/');
  });
}
// Detect an edit made while the plan was being reviewed, including a file newly
// created at a previously empty destination. Never store file contents.
function fileStamp(cwd,files){
  const buf=Buffer.allocUnsafe(128*1024);
  return hash(JSON.stringify(scope(cwd,files).map(file=>{
    const target=path.join(cwd,file);
    if(!fs.existsSync(target))return null;
    const digest=createHash('sha256'),fd=fs.openSync(target,'r');
    try{let n;while((n=fs.readSync(fd,buf,0,buf.length,null))>0)digest.update(buf.subarray(0,n))}
    finally{fs.closeSync(fd)}
    return digest.digest('hex');
  })));
}
function add(r,msg,actor=r.host){r.updated=clock();r.events.push({at:r.updated,actor,msg:clean(msg).slice(0,260)});}
function reroute(r,t){
  if(t.owner==='deepseek'){delete t.model;delete t.effort;}
  t.owner=r.host;t.state='ready';delete t.plan;delete t.job;delete t.call;delete t.requestHash;delete t.baseline;t.stage='local';
  add(r,'已交回主控，等待接手');
}
function recordUsage(r,t,res){
  const u=res.usage??{};
  const input=u.inputTokens!=null?u.inputTokens+(u.cacheReadTokens??0)+(u.cacheWriteTokens??0):u.prompt_tokens;
  const output=u.outputTokens??u.completion_tokens;
  const known=[input,output].every(n=>Number.isSafeInteger(n)&&n>=0);
  const usage=known?{input,output,hit:u.cache_hit_ratio??null,first:u.firstStep?.cache_hit_ratio??null}:null;
  const tools=res.modelEvidence?.tools;
  if(known)r.usage.push(usage);
  else add(r,'本阶段未回报用量，累计仅含已回报部分','deepseek');
  (r.attempts??=[]).push({stage:t.stage,job:t.job,status:res.status??(res.ok?'succeeded':'failed'),
    tools:tools?{count:tools.count,errors:tools.errors,names:(Array.isArray(tools.names)?tools.names:[]).filter(n=>typeof n==='string'&&/^[A-Za-z0-9_.-]{1,64}$/.test(n)).slice(0,20)}:null,
    started:t.started,ended:clock(),usage,changed:res.actualChanges?.total??null});
}
export class Core{
  constructor(dbfile,api=adapters){
    this.api=api;
    if(dbfile!==':memory:')fs.mkdirSync(path.dirname(dbfile),{recursive:true});
    this.db=new DatabaseSync(dbfile);
    this.db.exec('PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, stamp TEXT, data TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS grants(host TEXT, cwd TEXT, PRIMARY KEY(host,cwd))');
  }
  close(){this.db.close()}
  defaultGrant(r){return !!this.db.prepare('SELECT 1 FROM grants WHERE host=? AND cwd=?').get(r.host,r.cwd)}
  read(id){const row=this.db.prepare('SELECT data FROM rooms WHERE id=?').get(id);assert(row,'找不到任务');return JSON.parse(row.data)}
  list(){return this.db.prepare('SELECT data FROM rooms ORDER BY stamp DESC').all().map(x=>JSON.parse(x.data))}
  // Keep a consistent read snapshot across the picker and the selected card.
  // Sort only compact entries. Never materialize every timeline in JS.
  panel(id,host='all',mode='pinned'){
    this.db.exec('BEGIN');
    try{
      const rooms=[];
      let firstLive,firstPending,firstForHost,requested;
      const rows=this.db.prepare(`
        SELECT r.id,r.stamp,json_extract(r.data,'$.title','$.host','$.rev') AS summary,
          (SELECT group_concat(CASE
            WHEN json_extract(t.value,'$.call') IS NOT NULL THEN 'L'
            WHEN json_extract(t.value,'$.state')='failed' THEN 'F'
            WHEN json_extract(t.value,'$.state')='done' THEN 'D'
            ELSE 'P' END,'') FROM json_each(r.data,'$.tasks') t) AS flags
        FROM rooms r
        WHERE coalesce(json_extract(r.data,'$.archived'),0)=0
        ORDER BY r.stamp DESC,r.rowid DESC`);
      for(const row of rows.iterate()){
        const [title,owner,rev]=JSON.parse(row.summary);
        const live=row.flags.includes('L'),pending=/[^D]/.test(row.flags);
        const entry={id:row.id,title,host:owner,updated:row.stamp,rev,live,pending};
        rooms.push(entry);
        if(entry.id===id)requested=entry;
        if(host&&host!=='all'&&owner!==host)continue;
        firstForHost??=entry;
        if(live)firstLive??=entry;
        if(pending&&!row.flags.includes('F'))firstPending??=entry;
      }
      const preferred=mode==='follow'||!requested?firstLive??firstPending:null;
      const selected=preferred??requested??firstForHost??rooms[0];
      const recent=[];
      let budget=96*1024;
      if(!requested)for(const entry of rooms.slice(0,12)){
        if(entry===selected||entry.pending||entry.live)continue;
        const preview=this.view(this.read(entry.id)),bytes=Buffer.byteLength(JSON.stringify(preview));
        if(bytes>budget||bytes>32768)continue;
        recent.push(preview);budget-=bytes;
        if(recent.length===6)break;
      }
      return {rooms,recent,room:selected?this.view(this.read(selected.id)):null};
    }finally{this.db.exec('ROLLBACK')}
  }
  transaction(fn){
    this.db.exec('BEGIN IMMEDIATE');
    try{const a=fn();this.db.exec('COMMIT');return a}catch(e){this.db.exec('ROLLBACK');throw e}
  }
  change(id,fn,key){return this.transaction(()=>{
    const r=this.read(id);fn(r,key?byId(r,key):current(r));r.rev++;
    this.db.prepare('UPDATE rooms SET data=?,stamp=? WHERE id=?').run(JSON.stringify(r),r.updated,id);return r;
  })}
  create({prompt,host='codex',thread=process.env.CODEX_THREAD_ID,workspace,files=[],difficulty='auto',acceptance=[],title,ds=true,textReview=false,reviewTask='',dsTask='',reviewModel,reviewEffort}){
    assert(typeof prompt==='string'&&prompt.trim()&&prompt.length<=4200&&clean(prompt)===prompt,'请提供不含密钥的简短任务摘要（不超过 4200 字符）');
    assert(typeof thread==='string'&&/^[A-Za-z0-9_.-]{6,120}$/.test(thread),'需提供真实主会话 ID');
    assert(path.isAbsolute(workspace)&&fs.statSync(workspace).isDirectory(),'缺少工作区');
    const cwd=fs.realpathSync(workspace);files=scope(cwd,files);
    assert(Array.isArray(acceptance)&&acceptance.every(x=>typeof x==='string'&&x&&clean(x)===x),'验收条件异常');
    for(const brief of [reviewTask,dsTask])assert(typeof brief==='string'&&brief.length<=1200&&clean(brief)===brief&&(!brief||brief.trim()),'成员任务描述无效');
    const blocked=ds===false||excludesDS(prompt)||excludesDS(dsTask);
    const {tasks,estimate,warning}=plan({prompt,files,host,difficulty,ds:!blocked,reviewTask,dsTask,textReview,reviewModel,reviewEffort},this.api.catalog);
    const r={id:randomUUID(),host,thread,cwd,prompt,title:clean(title??prompt).slice(0,70),files,acceptance,estimate,
      rev:1,epoch:0,grant:blocked?'off':'ask',blocked,created:clock(),events:[],usage:[],attempts:[],tasks:tasks.map(t=>({...t,state:'ready'}))};
    if(tasks.some(t=>t.id==='build'&&!t.planOnly))assert(acceptance.length>0,'编写任务需验收标准');
    if(tasks.some(t=>t.planOnly)&&!acceptance.length)r.acceptance=['只读回答指定问题，文件改动数为零。'];
    add(r,'已拆分 '+tasks.length+' 项任务，最终验收归主控');
    if(warning)add(r,warning);
    if(tasks[0].id==='review'&&independentDS(r))add(r,'对端复核与 DeepSeek 只读任务可并行');
    if(blocked)add(r,'本任务排除 DeepSeek');
    return this.transaction(()=>{
      if(!blocked&&this.defaultGrant(r)){
        r.grant='auto';add(r,'沿用本项目的 DS 免询问设置');
      }
      this.db.prepare('INSERT INTO rooms VALUES(?,?,?)').run(r.id,r.updated,JSON.stringify(r));return r;
    });
  }
  // No state transition that can release a writer is allowed while its termination is uncertain.
  command(id,op,arg={},expected){
    return this.change(id,(r,t)=>{
      if(expected!=null&&op!=='stop')assert(r.rev===expected,'任务已变更，请刷新后重试');
      if(op==='remember'||op==='forget'){
        if(op==='remember'){
          assert(t&&!r.blocked&&r.grant!=='off'&&!r.tasks.some(x=>x.state==='stopping'),'本任务不可开启免询问');
          assert(r.tasks.some(x=>x.owner==='deepseek'&&x.state!=='done'),'没有待执行的 DS 任务');
          this.db.prepare('INSERT OR IGNORE INTO grants VALUES(?,?)').run(r.host,r.cwd);
          r.grant='auto';add(r,'已授权本任务及同一主控下本项目的新任务使用 DS');
        }else{
          this.db.prepare('DELETE FROM grants WHERE host=? AND cwd=?').run(r.host,r.cwd);
          add(r,'本项目新任务将恢复首次询问');
        }
        return;
      }
      assert(t,'任务已验收');
      if(op==='note'){
        assert(/^[\w\u4e00-\u9fa5 .-]{1,40}$/.test(arg.agent)&&typeof arg.note==='string'&&arg.note.trim(),'需要成员名和简短动作');
        assert(['running','waiting','done','failed'].includes(arg.state),'成员状态错误');
        r.members??=[];
        const previous=r.members.find(m=>m.name===arg.agent);
        const entry={name:arg.agent,state:arg.state,note:clean(arg.note).slice(0,120),at:clock()};
        if(previous)Object.assign(previous,entry);else r.members.push(entry);
        add(r,entry.note,entry.name);
      }else if(op==='retry'){
        assert(t.state==='failed'&&!t.call&&!t.job&&['review','text'].includes(t.id),'仅可重试已确认失败的审阅');
        if(t.id==='text')assert(t.owner==='deepseek'&&approved(r)&&!r.blocked,'未获 DS 授权');
        t.state='ready';delete t.result;delete t.ended;add(r,t.id==='text'?'主控确认仅重试 DS 文本复核':'主控重新提交审阅');
      }else if(op==='stop'){
        r.grant='off';r.epoch++;
        delete r.relay;
        this.db.prepare('DELETE FROM grants WHERE host=? AND cwd=?').run(r.host,r.cwd);
        add(r,'禁止新的 DS 请求');
        for(const item of r.tasks.filter(x=>x.owner==='deepseek'&&x.state!=='done')){
          if(item.call){item.state='stopping';add(r,'正在等待原调用终止','deepseek')}
          else reroute(r,item);
        }
      }else if(op==='allow'||op==='auto'){
        assert(!r.blocked&&!r.tasks.some(x=>x.state==='stopping'),'已明确排除 DS 或仍在停用');
        r.grant=op==='auto'?'auto':'once';add(r,op==='auto'?'已提前授权本任务 DS':'本任务已授权 DS，后续不再询问');
      }else if(op==='assign'){
        const item=r.tasks.find(x=>x.id===arg.task);
        assert(item&&item.state==='ready'&&!item.call&&['review','build','text'].includes(item.id)&&!item.plan,'仅能改派未开始或已安全交回的任务');
        const eligible=[r.host];
        if(item.id==='review')eligible.push(r.host==='codex'?'antigravity':'codex');
        else if(r.grant!=='off'&&!r.blocked)eligible.push('deepseek');
        assert(eligible.includes(arg.owner),'成员不具备所需权限');
        item.owner=arg.owner;item.stage=null;
        if(item.id!=='review'){
          if(item.owner==='deepseek')Object.assign(item,dsDefaults);
          else{delete item.model;delete item.effort}
        }
        if(item.owner==='deepseek'&&item.id==='build'&&!r.estimate.inputMax)r.estimate=route({prompt:'使用 DS 编写 '+r.prompt,files:r.files}).estimate;
        add(r,item.title+' → '+item.owner);
      }else if(op==='handover'){
        if(arg.task&&arg.task!=='x'){
          const target=byId(r,arg.task);
          assert(target&&(target===t||['failed','planned'].includes(target.state))&&target.state!=='done','不可交回该步骤');
          t=target;
        }
        assert(!t.call&&t.id!=='accept','未确认原任务结束');reroute(r,t);
      }else if(op==='approve-plan'){
        assert(approved(r)&&!t.planOnly&&t.state==='planned'&&t.plan?.digest===arg.digest&&t.plan.epoch===r.epoch&&
          (t.writeNeeds??[]).every(key=>byId(r,key)?.state==='done')&&!r.tasks.some(x=>x.call),'计划已失效或未获主控核验');
        t.state='ready';t.stage='write';add(r,'主控已核对计划与写入清单');
      }else if(op==='done'){
        assert(!t.call&&t.owner===r.host&&t.id===arg.task&&t.state==='ready','只能完成指定的主控步骤');
        if(t.id==='accept')assert(!r.members?.some(m=>m.state!=='done'),'另有成员尚未完成');
        assert(typeof arg.note==='string'&&arg.note.trim(),'请填写验收证据');
        t.state='done';t.result=clean(arg.note);t.ended=clock();add(r,t.title+' · '+t.result);
      }else throw Error('未知操作');
    });
  }
  claim(id,native=false,key){
    return this.change(id,(r,t)=>{
      assert(t&&t.owner!==r.host&&t.state==='ready'&&!t.call,'当前没有可派发的任务');
      assert(readyFor(r,t),'前置工作未完成');
      const stage=t.id==='build'?(t.plan?'write':'plan'):t.id;
      if(t!==current(r))assert(t===independentDS(r)&&byId(r,'review')?.call,'只允许已登记的独立只读任务并行');
      assert(!r.tasks.some(x=>x.call&&(x.owner===t.owner||x.stage==='write'||stage==='write')),'该成员或写入任务仍在执行');
      if(native)assert(r.host==='antigravity'&&stage==='review'&&t.owner==='codex','当前步骤不可使用反重力原生审阅');
      if(t.owner==='deepseek')assert(approved(r)&&!r.blocked,'请先授权 DS');
      if(stage==='write')assert(!t.planOnly&&t.stage==='write'&&t.plan?.session&&t.plan.epoch===r.epoch&&
        (t.writeNeeds??[]).every(k=>byId(r,k)?.state==='done'),'未核准计划');
      if(t.id==='build'&&!t.planOnly){
        const stamp=fileStamp(r.cwd,r.files);
        if(stage==='write')assert(t.baseline===stamp,'计划后目标文件已变化，停止写入，请交回主控复核');
        else t.baseline=stamp;
      }
      for(const other of this.list()){
        if(other.id===id||!(contains(other.cwd,r.cwd)||contains(r.cwd,other.cwd)))continue;
        assert(!other.tasks.some(x=>x.call&&(x.id==='build'||t.id==='build')),'该工作区已有未结束的作业');
      }
      t.stage=stage;t.call=randomUUID();t.state='running';t.started=clock();t.job=null;
      if(stage==='text'){
        t.worker=process.pid;t.textSession='trio_'+t.call;t.textInstruction=textInstruction;delete t.bridgePid;
      }
      delete t.requestHash;delete t.ended;
      if(native)t.native='trio_'+t.call;
      const action=t.planOnly?'只读分析':({plan:'只读规划',write:'编写与初测',review:'只读审阅',text:'文本复核'})[stage];
      const summary=t.brief||t.summary;
      const model=t.id==='review'?t.model:t.owner==='deepseek'?(t.model??dsDefaults.model):null;
      const effort=t.id==='review'?t.effort:'high';
      add(r,action+'已派发'+(model?' · '+model+(effort&&!model.endsWith('-'+effort)?' / '+effort:''):'')+(summary?' · '+summary:''),t.owner);
    },key);
  }
  // The Antigravity terminal may be unable to launch Python directly. Hand a
  // scoped read-only request to the original host's registered MCP client.
  nativeReview(id){
    const room=this.claim(id,true),t=current(room);
    return {...this.view(room),dispatch:{tool:'codex_bridge/agent_codex',arguments:{
      cwd:room.cwd,prompt:reviewPrompt(room),mode:'review',model:t.model??'gpt-6.3-astra',reasoning_effort:t.effort??'high',session_id:t.native,timeout:180}}};
  }
  receiveReview(id,receipt){
    const r=this.read(id),t=current(r);
    assert(r.host==='antigravity'&&t?.id==='review'&&t.call&&t.native&&t.owner==='codex','无本机待回交的审阅');
    assert(receipt?.session_id===t.native&&receipt.agent==='codex'&&receipt.mode==='review'&&
      typeof receipt.cwd==='string'&&path.isAbsolute(receipt.cwd)&&path.relative(receipt.cwd,r.cwd)==='','审阅回执与任务不符');
    assert(['success','failed','timeout'].includes(receipt.status),'原审阅终态未知');
    if(receipt.status==='success'){
      assert(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(receipt.thread_id)&&
        typeof receipt.reply==='string'&&receipt.reply.trim(),'缺少 Codex 会话或回复');
      if(this.api.reviewThread)assert(this.api.reviewThread(r.cwd,t.native)===receipt.thread_id,'本机桥接登记的 Codex 线程与回执不符');
    }
    return this.settle(id,t.call,receipt);
  }
  settle(id,call,res){
    return this.change(id,r=>{
      const t=r.tasks.find(x=>x.call===call);
      assert(call&&t?.call===call,'已忽略旧调用回执');
      const ds=t.owner==='deepseek';
      if(t.id==='build'){
        assert(t.job&&res.jobId===t.job&&res.mode===t.stage&&res.workspace&&path.resolve(res.workspace).toLowerCase()===r.cwd.toLowerCase(),'作业身份不一致');
        assert(['succeeded','failed','interrupted','timed_out','cancelled','scope_violation','no_changes'].includes(res.status)&&!res.recoveryPending,'未确认作业终态');
      }
      if(ds)recordUsage(r,t,res);
      if(t.id==='text'){delete t.worker;delete t.bridgePid;delete t.textSession;delete t.textInstruction}
      if(res.restored)add(r,'已核对原文本会话并找回应答，未重新发送','deepseek');
      if(t.id==='review')t.parallelCall=t.call;
      if(t.native){t.reviewSession=t.native;t.reviewThread=res.thread_id;delete t.native;}
      t.call=null;t.ended=clock();
      const changes=res.actualChanges;
      if(changes)t.changes=changes.files?.map(x=>x.path)??[];
      if(t.state==='stopping'||(ds&&!approved(r))){
        add(r,'原请求已结束 · '+res.status+'，需检查现有改动',t.owner);reroute(r,t);return;
      }
      const ok=t.id==='review'?res.status==='success':t.id==='text'?res.ok===true:res.status==='succeeded';
      if(!ok){t.state='failed';t.result=clean(res.error?.message??res.error??'任务未成功');add(r,t.result,t.owner);return}
      t.result=clean(res.finalSummary??res.reply);
      if(t.id==='text')t.result=finalText(t.brief||r.prompt,t.result);
      if((t.id==='review'||t.id==='text')&&!t.result.trim()){
        t.state='failed';add(r,'审阅未返回有效答复',t.owner);return;
      }
      if(t.stage==='plan'){
        if(!res.sessionIdVerified||!res.sessionId||changes?.total!==0||!t.result){
          t.state='failed';add(r,'计划会话未验证、缺少摘要或出现写入',t.owner);return;
        }
        if(t.planOnly){
          t.state='done';add(r,'只读分析已交回，待主控验收',t.owner);return;
        }
        t.plan={session:res.sessionId,digest:hash(JSON.stringify([r.id,r.files,r.epoch,t.job,t.result,res.sessionId,t.baseline])),epoch:r.epoch,job:t.job};
        t.state='planned';add(r,'只读计划已交回，待主控核对',t.owner);return;
      }
      if(t.stage==='write'&&(!res.sessionIdVerified||t.plan?.session!==res.sessionId||!changes?.total||changes.outsideScopeCount!==0||changes.truncated||!t.changes?.length||t.changes.some(p=>!r.files.includes(p.replaceAll('\\','/'))))){
        t.state='failed';add(r,'写入范围、改动或会话验证失败',t.owner);return;
      }
      t.state='done';add(r,t.title+'已交回，待主控验收',t.owner);
    });
  }
  matchesJob(r,t,id){
    if(!t?.call||t.job||!t.requestHash||t.id!=='build'||t.owner!=='deepseek')return false;
    try{
      const j=this.api.jobFile(id);
      if(j.jobId!==id||j.mode!==t.stage||j.workspace!==r.cwd||!(Date.parse(j.createdAt)>=Date.parse(t.started)))return false;
      if(j.mode==='write'?(!t.plan?.session||j.sessionRequested!==t.plan.session):j.sessionRequested!=null)return false;
      const expected=j.mode==='write'?r.files:[];
      if(!Array.isArray(j.scope)||j.scope.length!==expected.length||j.scope.some(f=>f.isDir!==false))return false;
      const actual=j.scope.map(f=>f.path.replaceAll('\\','/')).sort();
      if([...expected].sort().some((file,i)=>file!==actual[i]))return false;
      return this.api.jobFile(id,'prompt.json').taskSha256===t.requestHash;
    }catch{return false}
  }
  attach(id,job){
    return this.change(id,r=>{
      const t=dsBuild(r);assert(t,'没有可接管的作业');
      assert(this.matchesJob(r,t,job),'拒绝不匹配的作业');
      assert(!this.list().some(other=>other.tasks.some(a=>a.job===job||a.plan?.job===job)||
        other.attempts?.some(a=>a.job===job)),'作业已被记录，禁止重复接管');
      t.job=job;if(t.state!=='stopping')t.state='running';
      add(r,'已找回原作业 · '+job,'deepseek');
    });
  }
  async recoverText(id){
    const r=this.read(id),t=liveText(r);
    assert(t&&t.stage==='text'&&!t.job&&['running','unknown','stopping'].includes(t.state),'没有待核对的文本调用');
    assert(overdue(t),'文本请求尚在等待期内，禁止重派');
    const session=t.textSession??'trio_'+id;
    assert(session==='trio_'+t.call||(!t.textSession&&session==='trio_'+r.id),'文本会话标识异常');
    const state=await this.api.inspectText({session,started:t.started,worker:t.worker,bridgePid:t.bridgePid,
      expected:'Instruction:\n'+(t.textInstruction??legacyInstruction)+'\n\nText:\n'+(t.brief||r.prompt)});
    assert(!state.busy,'原文本进程或会话仍在使用，禁止重派');
    assert(state.reply?.trim()||state.missing===true,'无法确认原文本调用');
    // settle checks the call identity again inside the same SQLite transaction.
    return this.settle(id,t.call,state.reply?
      {ok:true,reply:state.reply,status:'succeeded',restored:true}:
      {ok:false,status:'interrupted',error:'DS 文本调用已中断，未找回回执，未自动重发'});
  }
  async recover(id){
    const r=this.read(id),t=dsBuild(r);
    assert(t?.call&&t.owner==='deepseek'&&t.id==='build','没有待恢复的 DS 作业');
    if(!t.job){
      assert(t.requestHash,'缺少原始派发记录，禁止重派');
      const matches=this.api.jobIds(t.started).filter(job=>this.matchesJob(r,t,job));
      assert(matches.length===1,'未找到唯一匹配的作业，请核对原调用，禁止重派');
      this.attach(id,matches[0]);
    }
    return this.poll(id);
  }
  async poll(id){
    const r=this.read(id),t=dsBuild(r);assert(t?.job&&t.call,'当前无可跟踪的作业');
    if(t.state==='stopping')await this.api.ds('deepseek_cancel',{jobId:t.job});
    const result=await this.api.ds('deepseek_status',{jobId:t.job,waitSeconds:120});
    if(['running','starting'].includes(result.status)||result.recoveryPending)return this.read(id);
    // The original poller and the stop button can see the same terminal result.
    try{return this.settle(id,t.call,result)}
    catch(err){
      const latest=this.read(id);
      if(dsBuild(latest)?.call!==t.call)return latest;
      throw err;
    }
  }
  async step(id,key){
    const r=this.claim(id,false,key),t=key?byId(r,key):current(r);
    const fresh=this.read(id);
    if(t.owner==='deepseek'&&(!approved(fresh)||fresh.epoch!==r.epoch)){
      return this.change(id,(s,a)=>{assert(a.call===t.call,'旧调用');reroute(s,a)},t.id);
    }
    let response;
    try{
      if(t.id==='review')response=await this.api.review(t.owner,r.cwd,reviewPrompt(r),t.model,t.effort);
      else if(t.id==='text')response=await this.api.ds('ask_deepseek',{text:t.brief||r.prompt,session_id:t.textSession,
        model:t.model??dsDefaults.model,thinking:true,reasoning_effort:t.effort??dsDefaults.effort,instruction:textInstruction,timeout_seconds:120},
        pid=>this.change(id,(s,item)=>{
          assert(item.call===t.call&&approved(s)&&s.epoch===r.epoch,'文本调用已停用或变化');
          item.bridgePid=pid;
        },'text'));
      else{
        const write=t.stage==='write';
        const args={workspace:r.cwd,mode:t.stage,task:write?'主控已审核通过原方案。仅实现已批准的文件并运行初测，简要回报测试和文件差异。':
          t.planOnly?(t.brief||r.prompt)+'\n仅做指派给 DeepSeek 的只读分析，直接简短回答，禁止写入或执行命令。':
          (t.brief||r.prompt)+'\n仅规划下列文件：'+r.files.join('、')+'。只读，禁止修改。请简短列出步骤、文件与测试。',
          acceptance:r.acceptance,allowFiles:write?r.files:[],...(write?{sessionId:t.plan.session}:{}),constraints:['仅限当前目录和指定文件，不安装依赖，不委派子任务。']};
        args.task+='\n本次派发标识 '+t.call;
        const before=this.change(id,(s,item)=>{
          assert(item.call===t.call,'调用已经变更');
          if(!approved(s)||s.epoch!==r.epoch)reroute(s,item);
          else item.requestHash=hash(args.task);
        },t.id);
        if(!approved(before)||before.epoch!==r.epoch)return before;
        const job=await this.api.ds('deepseek_start',args);
        assert(job.ok&&job.jobId,'未收到作业编号');
        this.change(id,(s,item)=>{
          assert(item?.call===t.call,'调用失效');
          if(item.job){assert(item.job===job.jobId,'原作业编号不一致');return}
          item.job=job.jobId;add(s,'作业已启动 · '+job.jobId,'deepseek');
        },t.id);
        return await this.poll(id);
      }
    }catch(error){
      return this.change(id,(s,item)=>{
        if(item?.call!==t.call)return;
        if(error.rejected&&!item.job){item.call=null;item.state='failed';if(s.grant==='off')reroute(s,item)}
        else if(item.state!=='stopping')item.state='unknown';
        add(s,clean(error.message)+' · '+(item.call?'请核对原调用，禁止重派':'未发起'),t.owner);
      },t.id);
    }
    return this.settle(id,t.call,response);
  }
  // Only an authenticated native dispatch can mint a one-use ticket. The desktop
  // never accepts task text, workspace names, model options or shell commands.
  offer(id,session,waitMs){
    const key=randomUUID();
    this.change(id,r=>{
      const review=byId(r,'review'),other=independentDS(r);
      assert(r.host==='antigravity'&&review?.native===session&&review?.call&&review.state==='running'&&
        other&&!r.blocked&&r.grant!=='off'&&(!r.relay||r.relay.expires<Date.now()),'没有已登记的并行请求');
      r.relay={proof:hash(key),session,epoch:r.epoch,step:other.id,expires:Date.now()+5000,waitMs:waitMs===120000?120000:0};
    });
    return key;
  }
  withdraw(id,key){
    return this.change(id,r=>{if(r.relay?.proof===hash(key))delete r.relay});
  }
  async receiveTicket(id,key){
    let ticket;
    this.change(id,r=>{
      ticket=r.relay;
      const review=byId(r,'review'),other=independentDS(r);
      assert(ticket&&ticket.proof===hash(key)&&ticket.expires>=Date.now()&&ticket.epoch===r.epoch&&
        r.host==='antigravity'&&!r.blocked&&r.grant!=='off'&&other?.id===ticket.step&&
        [review?.native,review?.reviewSession].includes(ticket.session),'并行请求已失效');
      delete r.relay;
    });
    return this.alongside(id,ticket.session,{waitMs:ticket.waitMs,epoch:ticket.epoch,step:ticket.step});
  }
  // Bind any delayed DS launch to the review that requested it. An old
  // approval waiter may never start a write or join a replacement review.
  async alongside(id,session,{waitMs=0,interval=600,epoch,step}={}){
    const until=Date.now()+waitMs;
    for(;;){
      const r=this.read(id),review=byId(r,'review'),other=independentDS(r);
      if(!other||!review||!session||(epoch!=null&&epoch!==r.epoch)||(step&&other.id!==step))return r;
      const expected=review.call?[review.call,review.native]:[review.reviewSession,review.parallelCall];
      if(!expected.includes(session))return r;
      if(!['running','done'].includes(review.state))return r;
      if(approved(r)&&!r.blocked)return this.step(id,other.id);
      if(r.grant!=='ask'||Date.now()>=until)return r;
      await new Promise(resolve=>setTimeout(resolve,interval));
    }
  }
  async run(id,{waitMs=0,interval=600}={}){
    for(let i=0;i<6;i++){
      const until=Date.now()+waitMs;
      let r=this.read(id),t=current(r);
      if(overdue(liveText(r)))return this.recoverText(id);
      const build=dsBuild(r);
      if(build?.job)return this.poll(id);
      if(build?.requestHash&&['unknown','stopping'].includes(build.state))return this.recover(id);
      if(t?.id==='review'&&t.call&&independentDS(r))return this.alongside(id,t.call,{waitMs,interval});
      while(t?.owner==='deepseek'&&r.grant==='ask'&&t.state==='ready'&&Date.now()<until){
        await new Promise(ok=>setTimeout(ok,interval));
        r=this.read(id);t=current(r);
      }
      if(!t||t.owner===r.host||t.state!=='ready'||(t.owner==='deepseek'&&!approved(r)))return r;
      if(t.id==='review'&&independentDS(r)){
        const peer=this.step(id,t.id);
        const key=byId(this.read(id),'review').call;
        const jobs=await Promise.allSettled([peer,this.alongside(id,key,{waitMs,interval})]);
        const failed=jobs.find(x=>x.status==='rejected');
        if(failed)throw failed.reason;
        return this.read(id);
      }
      const advanced=await this.step(id,t.id);
      if(current(advanced)?.call)return advanced;
    }
    return this.read(id);
  }
  view(r){
    const t=current(r),usage=r.usage.reduce((a,b)=>({input:a.input+b.input,output:a.output+b.output}),{input:0,output:0});
    // Older rooms recorded starts and token receipts separately.
    const started=r.events.filter(e=>e.actor==='deepseek'&&/^(作业已启动 · |已找回原作业 · |文本复核已派发)/.test(e.msg)).length;
    const running=r.tasks.filter(x=>x.call),live=dsBuild(r);
    const pending=running.some(x=>x.owner==='deepseek');
    const missing=Math.max(0,started-(pending?1:0)-r.usage.length,(r.attempts??[]).filter(a=>!a.usage).length);
    const events=missing&&!r.events.some(e=>e.msg.startsWith('本阶段未回报用量'))?
      [...r.events,{at:r.updated,actor:'deepseek',msg:'有 '+missing+' 个阶段未回报用量，累计仅含已回报部分'}]:r.events;
    const heartbeat=live?.job?this.api.heartbeat?.(live.job):null;
    const age=Date.now()-Date.parse(heartbeat?.at);
    // A missing or stale five-second lease is an observation gap, never proof of termination.
    const observation=!live?.job?null:!Number.isFinite(age)?'unavailable':age>30000?'stale':'recent';
    const staleText=overdue(liveText(r));
    const phase=!t?'已验收':running.some(x=>x.state==='stopping')?'终止待确认':staleText||running.some(x=>x.state==='unknown')?'待核对原调用':running.length>1?'并行中':running.length?'运行中':t.state==='failed'?'任务失败':t.state==='planned'?'计划待主控复核':t.call?'运行中':t.owner==='deepseek'&&!approved(r)?'等待 DS 授权':t.id==='accept'?'待主控验收':t.owner===r.host?'待主控处理':'待派发';
    return {id:r.id,title:r.title,host:r.host,thread:r.thread,workspace:r.cwd,rev:r.rev,phase,grant:r.grant,blocked:r.blocked,files:r.files,estimate:r.estimate,usage:r.usage.length?usage:null,events,updated:r.updated,
      usageComplete:missing?false:pending||!r.usage.length?null:true,usageMissing:missing,attempts:r.attempts??[],
      awaitingReview:t?.native?{session_id:t.native,tool:'codex_bridge/agent_codex'}:undefined,
      remember:this.defaultGrant(r),members:r.members??[],heartbeat,observation,
      tasks:r.tasks.map(({plan,call,baseline,requestHash,parallelCall,worker,bridgePid,textSession,textInstruction,...a})=>({...a,digest:plan?.digest,active:!!call,current:!!call||t?.id===a.id,
        observation:call&&a.id==='text'&&staleText?'stale':call&&a.id===live?.id?observation:null,
        blockedBy:a.needs.filter(dep=>!r.tasks.some(x=>x.id===dep&&x.state==='done'))}))};
  }
}
