import { DatabaseSync } from 'node:sqlite';
import { createHash,randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {route,excludesDS} from './planner/router.mjs';
import {plan} from './planner/models.mjs';
import {dsDefaults} from './planner/catalog.mjs';
import {reviewBudget,textBudget,outerWaitMs,textWaitMs,retryBudget,reviewTimeoutMessage,watchDelivery,maxReviewSeconds} from './planner/limits.mjs';
import * as adapters from './adapters.mjs';
import {contains,scope,fileStamp,validateModule,exclusive,deliver,verifyArtifacts,offerEdits} from './module-files.mjs';

const clock=()=>new Date().toISOString();
const pickerLimit=50;
const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
const current=r=>r.tasks.find(t=>t.state!=='done');
const reviewPrompt=r=>'只读任务，禁止改文件、额外委派。按任务指定的内容、篇幅和格式作答，未指定时简要回答。任务：'+(r.tasks.find(t=>t.id==='review')?.brief||r.prompt);
function modulePrompt(r,t){
  const rules='仅本模块，禁止委派、终端、网络。';
  const first=t.round===1;
  const files=r.files??[];
  const acc=first&&!t.brief?[...new Set(r.acceptance??[])]:[];
  const brief=!first?'':t.brief?'\n分工：'+t.brief:'\n任务：'+r.prompt+
    (files.length?'\n文件：'+JSON.stringify(files):'')+(acc.length?'\n验收：'+JSON.stringify(acc):'');
  if(first&&!t.share&&!t.mcp)return rules+'只读，不写盘，记住要求，仅回一句计划。'+brief;
  // Keep the delivery prefix stable. Only the final line changes on rework.
  const format=t.textOnly?'只读，不写盘，直接返回完整成果。':t.directWrite?'仅写清单内文件，简述结果。':
    '不写盘，仅回 JSON {"files":[{"path":"相对路径","content":"完整文本"}]}，每文件一项。';
  const reuse=!t.textOnly&&!t.directWrite&&t.artifacts&&files.length>1?
    '未改文件可用 {"path":"相对路径","unchanged":true}。':'';
  if(first)return rules+(t.share?'工作量目标约 '+t.share+'%，分工优先，按需规划或执行，主控整合终审。':'单次交付并自检。')+format+brief;
  const edits=offerEdits(t)?'长文件小改可用 {"path":"相对路径","edits":[{"old":"上版唯一原文","new":"新文"}]}，至多8处，不重叠，保留换行。不确定则交全文。':'';
  return rules+'沿用首轮要求，交付并自检。'+format+reuse+edits+(t.feedback?'\n修订：'+t.feedback:'');
}
function peerUsage(raw){
  const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
  const input=count(raw?.input_tokens),cached=count(raw?.cached_input_tokens),output=count(raw?.output_tokens);
  if(input===null&&output===null)return null;
  return {input,cached:input!==null&&cached!==null&&cached<=input?cached:null,output};
}
function moduleCache(turns=[]){
  const attempts=turns.filter(x=>x.status!=='authorization_required');
  const rows=attempts.filter(x=>x.usage?.cached!=null&&x.usage.input!=null);
  const input=rows.reduce((sum,x)=>sum+x.usage.input,0);
  const cached=rows.reduce((sum,x)=>sum+x.usage.cached,0);
  return {reportedTurns:rows.length,missingTurns:attempts.length-rows.length,
    input:rows.length?input:null,cached:rows.length?cached:null,ratio:input?cached/input:null};
}
const byId=(r,key)=>r.tasks.find(t=>t.id===key);
const readyFor=(r,t)=>t.needs.every(k=>byId(r,k)?.state==='done');
const independentDS=r=>r.tasks.find(t=>t.owner==='deepseek'&&!t.needs.length&&t.state==='ready'&&!t.call&&!t.plan);
const dsBuild=r=>r.tasks.find(t=>t.id==='build'&&t.owner==='deepseek'&&t.call);
const approved=r=>['once','auto'].includes(r.grant);
const codexId=r=>r.host==='codex'?r.thread:undefined;
const legacyInstruction='只审阅所给文字，简要回复。';
const textInstruction='直接完成给定任务，严格按指定格式只返回结果。仅在明确要求时评价文字。';
const textArgs=(r,t)=>({text:t.brief||r.prompt,session_id:t.textSession,
  model:t.model??dsDefaults.model,thinking:true,reasoning_effort:t.effort??dsDefaults.effort,instruction:textInstruction,timeout_seconds:t.timeoutSeconds});
function buildArgs(r,t){
  const write=t.stage==='write';
  const task=write?'主控已审核通过原方案。仅实现已批准的文件并运行初测，简要回报测试和文件差异。':
    t.planOnly?(t.brief||r.prompt)+'\n仅做指派给 DeepSeek 的只读分析，直接简短回答，禁止写入或执行命令。':
    (t.brief||r.prompt)+'\n仅规划下列文件：'+r.files.join('、')+'。只读，禁止修改。请简短列出步骤、文件与测试。';
  return {workspace:r.cwd,mode:t.stage,task:task+'\n本次派发标识 '+t.call,acceptance:r.acceptance,
    allowFiles:write?r.files:[],...(write?{sessionId:t.plan.session}:{}),constraints:['仅限当前目录和指定文件，不安装依赖，不委派子任务。']};
}
function fallbackTool(r,t){
  if(t.owner==='deepseek'){
    if(t.id==='build')return 'deepseek_harness/deepseek_start';
    if(t.id==='text'&&r.host==='antigravity')return 'deepseek_MCP/ask_deepseek';
  }
  // ask_antigravity cannot resume or assume write permission.
  if(r.host==='codex'&&t.owner==='antigravity'){
    const fresh=t.id==='module'&&t.round===1&&!t.directWrite&&!t.conversation;
    const needsSession=fresh&&/多轮|分轮|续接|(?:[两二三四五六]|[2-9]\d*)\s*轮|multi[- ]?turn|resume (?:the )?session/i
      .test([r.prompt,t.brief,...r.acceptance].join('\n'));
    if(t.id==='review'||fresh&&!needsSession)return 'antigravity_bridge/ask_antigravity';
  }
}
function finalText(task,reply){
  if(!/(?:只|仅)(?:需)?(?:回复|输出|返回|答)(?:一个)?数字|numbers? only/i.test(task))return reply;
  // Only strip an unambiguous answer label, never choose among several numbers.
  const m=/^(?:[^\d\n]{0,100}(?:回复|答案|结果|答|answer|result)\s*[:：]\s*)?([+-]?\d+(?:\.\d+)?%?)[。.]?$/i.exec(reply.trim());
  return m?m[1]:reply;
}
const liveText=r=>r.tasks.find(t=>t.id==='text'&&t.owner==='deepseek'&&t.call);
const peerStep=t=>t?.id==='review'||t?.id==='module';
const waiting=Symbol('waiting');
const overdue=t=>!!t&&t.state!=='queued'&&Date.now()-Date.parse(t.started)>=5000+
  (t.id==='text'?textWaitMs(t.timeoutSeconds??120):outerWaitMs(t.progress?.deadline??t.timeoutSeconds??180));
const redact=s=>String(s??'').replace(/(?:bearer\s+|sk[-_]|(?:api[_-]?key|token|secret|password)\s*[=:]\s*)[\w.-]{6,}/gi,'[已隐藏]');
const clean=s=>redact(s).slice(0,4200);
const timedOut=(seconds,outer=false)=>outer?
  '只读桥接等待超过 '+outerWaitMs(seconds)/1000+' 秒，已结束进程，未收到完整回执。未自动重发。':
  '对端只读任务超过 '+seconds+' 秒，桥接已终止本次调用。未自动重发，可拆分任务或由主控接手。';
const hash=s=>createHash('sha256').update(s).digest('hex');
function add(r,msg,actor=r.host){r.updated=clock();r.events.push({at:r.updated,actor,msg:clean(msg).slice(0,260)});}
function reroute(r,t){
  delete t.fallbackTool;delete t.mcp;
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
    this.store=dbfile===':memory:'?null:path.dirname(path.resolve(dbfile));
    if(dbfile!==':memory:')fs.mkdirSync(path.dirname(dbfile),{recursive:true});
    this.db=new DatabaseSync(dbfile);
    this.db.exec('PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, stamp TEXT, data TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS grants(host TEXT, cwd TEXT, PRIMARY KEY(host,cwd))');
  }
  close(){this.db.close()}
  defaultGrant(r){return r.host!=='codex'&&!!this.db.prepare('SELECT 1 FROM grants WHERE host=? AND cwd=?').get(r.host,r.cwd)}
  read(id){const row=this.db.prepare('SELECT data FROM rooms WHERE id=?').get(id);assert(row,'找不到任务');return JSON.parse(row.data)}
  list(){return this.db.prepare('SELECT data FROM rooms ORDER BY stamp DESC').all().map(x=>JSON.parse(x.data))}
  // Keep a consistent read snapshot across the picker and the selected card.
  // Sort only compact entries. Never materialize every timeline in JS.
  panel(id,host='all',mode='pinned'){
    this.db.exec('BEGIN');
    try{
      const newest=[],running=[];
      let order=0;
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
        const live=row.flags.includes('L'),pending=/[^D]/.test(row.flags);
        const [title,owner,rev]=JSON.parse(row.summary);
        const entry={id:row.id,title,host:owner,updated:row.stamp,rev,live,pending,order:order++};
        if(newest.length<pickerLimit)newest.push(entry);
        if(live&&running.length<pickerLimit)running.push(entry);
        if(entry.id===id)requested=entry;
        if(host&&host!=='all'&&owner!==host)continue;
        firstForHost??=entry;
        if(live)firstLive??=entry;
        if(pending&&!row.flags.includes('F'))firstPending??=entry;
      }
      const preferred=mode==='follow'||!requested?firstLive??firstPending:null;
      const selected=preferred??requested??firstForHost??newest[0];
      // Reserve space for the selection and live work, then restore the original
      // chronological order (including rowid ties). No history is archived.
      const rooms=selected?[...new Set([selected,...running,...newest])]
        .slice(0,pickerLimit).sort((a,b)=>a.order-b.order).map(({order,...entry})=>entry):[];
      const recent=[];
      let budget=96*1024;
      if(!requested)for(const entry of rooms.slice(0,12)){
        if(entry.id===selected.id||entry.pending||entry.live)continue;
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
  create({prompt,host='codex',thread=process.env.CODEX_THREAD_ID,workspace,files=[],difficulty='auto',acceptance=[],title,ds=true,textReview=false,reviewTask='',dsTask='',reviewModel,reviewEffort,reviewTimeoutSeconds,directWrite}){
    assert(typeof prompt==='string'&&prompt.trim()&&prompt.length<=4200&&clean(prompt)===prompt,'请提供不含密钥的简短任务摘要（不超过 4200 字符）');
    assert(typeof thread==='string'&&/^[A-Za-z0-9_.-]{6,120}$/.test(thread),'需提供真实主会话 ID');
    assert(path.isAbsolute(workspace)&&fs.statSync(workspace).isDirectory(),'缺少工作区');
    const cwd=fs.realpathSync(workspace);files=scope(cwd,files);
    assert(Array.isArray(acceptance)&&acceptance.every(x=>typeof x==='string'&&x&&clean(x)===x),'验收条件异常');
    for(const brief of [reviewTask,dsTask])assert(typeof brief==='string'&&brief.length<=1200&&clean(brief)===brief&&(!brief||brief.trim()),'成员任务描述无效');
    const chatAllowed=host==='codex'?this.api.codexConsent?.(thread):undefined;
    const blocked=ds===false||chatAllowed===false||excludesDS(prompt)||excludesDS(dsTask);
    const {tasks,estimate,warning}=plan({prompt,files,host,difficulty,ds:!blocked,reviewTask,dsTask,textReview,reviewModel,reviewEffort,reviewTimeoutSeconds,directWrite},this.api.catalog);
    const r={id:randomUUID(),host,thread,cwd,prompt,title:clean(title??prompt).slice(0,70),files,acceptance,estimate,
      rev:1,epoch:0,grant:blocked?'off':'ask',blocked,created:clock(),events:[],usage:[],attempts:[],tasks:tasks.map(t=>({...t,state:'ready'}))};
    if(tasks.some(t=>t.id==='build'&&!t.planOnly))assert(acceptance.length>0,'编写任务需验收标准');
    const module=byId(r,'module');
    if(module&&!module.textOnly){
      validateModule(r);exclusive(r,module);
      module.baseline=fileStamp(cwd,files);
    }
    if(tasks.some(t=>t.planOnly)&&!acceptance.length)r.acceptance=['只读回答指定问题，文件改动数为零。'];
    add(r,'已拆分 '+tasks.length+' 项任务，最终验收归主控');
    if(module?.share)add(r,'对端工作量目标约 '+module.share+'%，按任务分工，主控整合与终审');
    if(warning)add(r,warning);
    if(tasks[0].id==='review'&&independentDS(r))add(r,'对端复核与 DeepSeek 只读任务可并行');
    if(blocked)add(r,'本任务排除 DeepSeek');
    return this.transaction(()=>{
      if(!blocked&&chatAllowed===true){
        r.grant='auto';add(r,'沿用当前 Codex 对话的 DS 授权');
      }else if(!blocked&&this.defaultGrant(r)){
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
          assert(r.host!=='codex','Codex 仅按当前对话授权，请在原对话中明确要求使用 DS');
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
      }else if(op==='revise'){
        const m=byId(r,'module');
        assert(['package','accept'].includes(t.id)&&t.state==='ready'&&m&&m.owner!==r.host&&m.state==='done'&&m.conversation&&!m.call,'只能返工已交回、未验收的对端模块');
        assert(typeof arg.note==='string'&&arg.note.trim()&&arg.note===clean(arg.note)&&arg.note.length<=1200,'需要简短、无密钥的返工意见');
        assert(m.round<6,'本卡已达到 6 轮上限，请由主控接手');
        if(!m.textOnly)verifyArtifacts(r,m);
        const pack=byId(r,'package');
        if(pack){pack.state='ready';delete pack.result;delete pack.ended}
        m.round++;m.state='ready';m.feedback=arg.note;m.title='模块返工 · 第 '+m.round+' 轮';
        delete m.ended;delete m.started;delete m.result;
        add(r,'要求原会话返工 · '+arg.note);
      }else if(op==='retry'&&t.id==='module'){
        assert(t.state==='failed'&&!t.call&&t.canRetry,'仅可重试已核实的未派发或可恢复模块');
        t.state='ready';delete t.result;delete t.canRetry;delete t.fallbackTool;
        add(r,'原模块继续 · 第 '+t.round+' 轮');
      }else if(op==='retry'){
        assert(t.state==='failed'&&!t.call&&!t.job&&['review','text'].includes(t.id),'仅可重试已确认失败的审阅');
        if(t.id==='text')assert(t.owner==='deepseek'&&approved(r)&&!r.blocked,'未获 DS 授权');
        if(t.id==='review')t.timeoutSeconds=retryBudget(t);
        t.state='ready';delete t.result;delete t.ended;delete t.started;delete t.failureKind;delete t.fallbackTool;
        add(r,t.id==='text'?'主控确认仅重试 DS 文本复核':'主控重新提交审阅 · 限时 '+t.timeoutSeconds+' 秒');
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
        if(t.state==='queued'&&peerStep(t)&&!t.native&&!t.mcp&&!t.bridgePid&&t.queueNo!=null){
          delete t.queueNo;delete t.waitNoted;t.call=null;
          add(r,'已取消排队，未派发');
        }
        assert(!t.call&&t.id!=='accept','未确认原任务结束');reroute(r,t);
      }else if(op==='approve-plan'){
        assert(approved(r)&&!t.planOnly&&t.state==='planned'&&t.plan?.digest===arg.digest&&t.plan.epoch===r.epoch&&
          (t.writeNeeds??[]).every(key=>byId(r,key)?.state==='done')&&!r.tasks.some(x=>x.call),'计划已失效或未获主控核验');
        t.state='ready';t.stage='write';add(r,'主控已核对计划与写入清单');
      }else if(op==='done'){
        assert(!t.call&&t.owner===r.host&&t.id===arg.task&&t.state==='ready','只能完成指定的主控步骤');
        if(t.id==='accept'){
          assert(!r.members?.some(m=>m.state!=='done'),'另有成员尚未完成');
          const module=byId(r,'module');
          if(module&&module.owner!==r.host&&!module.textOnly)verifyArtifacts(r,module);
        }
        assert(typeof arg.note==='string'&&arg.note.trim(),'请填写验收证据');
        t.state='done';t.result=clean(arg.note);t.ended=clock();add(r,t.title+' · '+t.result);
      }else throw Error('未知操作');
    });
  }
  // Reservations live on the card. Only the original foreground process may
  // promote one. No background service, prompt copies or expiring model leases.
  peers(){
    return this.db.prepare(`SELECT r.id,json_extract(j.value,'$.state') AS state,
      json_extract(j.value,'$.queueNo') AS ticket,json_extract(j.value,'$.worker') AS worker,
      json_extract(j.value,'$.call') AS token,json_extract(j.value,'$.started') AS started,
      json_extract(j.value,'$.timeoutSeconds') AS timeoutSeconds,
      json_extract(j.value,'$.bridgePid') AS bridgePid FROM rooms r, json_each(r.data,'$.tasks') j
      WHERE json_extract(j.value,'$.id') IN ('review','module') AND json_extract(j.value,'$.call') IS NOT NULL
      AND json_extract(j.value,'$.state') IN ('running','queued')`).all().filter(job=>{
        // An abandoned reservation cannot strand unrelated folders. Never
        // release/retry the old call: its workspace guard and OS lock remain.
        if(job.state==='queued')return true;
        if(!job.worker)return !overdue(job);
        if(job.worker===process.pid)return true;
        try{return this.api.workersBusy?.(job)!==false}catch{return true}
      });
  }
  queuePeer(r,t,number){
    t.state='queued';t.queueNo=number;t.worker=process.pid;t.queuedAt??=clock();
    delete t.started;delete t.ended;delete t.bridgePid;delete t.progress;
    if(!t.waitNoted){add(r,'等待调度 · 桥接占用，空闲后自动执行',t.owner);t.waitNoted=true}
  }
  releaseWait(id,token,message){
    return this.change(id,(r,t)=>{
      assert(t?.state==='queued'&&t.call===token,'排队任务已变化');
      t.call=null;t.state='failed';t.ended=clock();t.result=clean(message);
      delete t.queueNo;delete t.worker;delete t.waitNoted;
      if(t.id==='module')t.canRetry=true;
      add(r,t.result,t.owner);
    });
  }
  async waitPeer(id,key,token,native=false){
    try{
      for(;;){
        const jobs=this.peers(),mine=jobs.find(x=>x.id===id&&x.token===token);
        assert(mine?.state==='queued'&&mine.worker===process.pid,'等待调度的调用已变化');
        const ahead=jobs.filter(x=>x.id!==id&&(x.state!=='queued'||x.ticket<mine.ticket));
        for(const job of ahead){
          if(job.state!=='queued'||!job.worker||job.worker===process.pid)continue;
          try{
            if(this.api.workersBusy?.(job)===false)
              this.releaseWait(job.id,job.token,'排队进程已退出，未派发。请由原主控重新确认。');
          }catch{} // Another waiter may already have reconciled it.
        }
        if(!ahead.length&&!await this.api.bridgeBusy?.(true)){
          try{return this.claim(id,native,key,false,{token})}
          catch(e){if(e!==waiting)throw e}
        }
        await new Promise(resolve=>setTimeout(resolve,750));
      }
    }catch(error){
      const r=this.read(id),t=byId(r,key);
      if(t?.state!=='queued'||t.call!==token)return r;
      return this.releaseWait(id,token,'排队复核失败，未派发 · '+error.message);
    }
  }
  claim(id,native=false,key,fallback=false,schedule){
    return this.change(id,(r,t)=>{
      if(schedule?.token){
        assert(t?.state==='queued'&&t.call===schedule.token&&t.worker===process.pid,'排队身份不符');
        t.state='ready';t.call=null;
      }
      if(fallback){
        assert(t&&t===current(r)&&t.state==='failed'&&t.fallbackTool&&t.fallbackTool===fallbackTool(r,t)&&
          !t.job&&!r.tasks.some(x=>x.call)&&!r.archived,'没有可安全切换到原生 MCP 的步骤');
        t.mcp=t.fallbackTool;t.state='ready';
        delete t.fallbackTool;delete t.result;delete t.canRetry;
      }
      assert(t&&t.owner!==r.host&&t.state==='ready'&&!t.call,'当前没有可派发的任务');
      assert(readyFor(r,t),'前置工作未完成');
      const stage=t.id==='build'?(t.plan?'write':'plan'):t.id;
      if(t!==current(r))assert(t===independentDS(r)&&byId(r,'review')?.call,'只允许已登记的独立只读任务并行');
      assert(!r.tasks.some(x=>x.call&&(x.owner===t.owner||x.stage==='write'||stage==='write')),'该成员或写入任务仍在执行');
      if(native)assert(r.host==='antigravity'&&(stage==='review'||(stage==='module'&&t.share))&&t.owner==='codex','当前步骤不可使用反重力原生派发');
      if(schedule&&peerStep(t)){
        if(!schedule.token){delete t.queuedAt;delete t.waitNoted}
        const peers=this.peers().filter(x=>x.id!==id);
        const number=t.queueNo??(1+Math.max(0,...peers.map(x=>x.ticket??0)));
        if(schedule.busy||peers.some(x=>x.state!=='queued'||x.ticket<number)){
          if(schedule.token)throw waiting;
          t.call=randomUUID();t.stage=stage;
          this.queuePeer(r,t,number);return;
        }
        delete t.queueNo;delete t.worker;
      }
      if(t.owner==='deepseek'){
        assert(approved(r)&&!r.blocked,'请先授权 DS');
        if(r.host==='codex'){
          const consent=this.api.codexConsent?.(r.thread);
          assert(fallback?consent===true:consent!==false,'当前 Codex 对话未授权 DeepSeek');
        }
      }
      if(stage==='write')assert(!t.planOnly&&t.stage==='write'&&t.plan?.session&&t.plan.epoch===r.epoch&&
        (t.writeNeeds??[]).every(k=>byId(r,k)?.state==='done'),'未核准计划');
      if(t.id==='build'&&!t.planOnly){
        const stamp=fileStamp(r.cwd,r.files);
        if(stage==='write')assert(t.baseline===stamp,'计划后目标文件已变化，停止写入，请交回主控复核');
        else t.baseline=stamp;
      }
      for(const other of this.list()){
        if(other.id===id||!(contains(other.cwd,r.cwd)||contains(r.cwd,other.cwd)))continue;
        assert(!other.tasks.some(x=>x.call&&!(schedule&&peerStep(t)&&x.state==='queued')&&
          [x.id,t.id].some(id=>id==='build'||id==='module')),'该工作区已有未结束的作业');
      }
      t.stage=stage;t.call=schedule?.token??randomUUID();t.state='running';t.started=clock();t.job=null;
      if(stage==='module'){
        delete t.progress;
        if(watchDelivery(t))t.timeoutSeconds=maxReviewSeconds;
        assert((native||r.host==='codex'&&t.owner==='antigravity')&&(t.round===1?!t.conversation:!!t.conversation),'请通过原主控续接模块');
        if(!t.textOnly){
          validateModule(r);exclusive(r,t);
          assert(t.baseline===fileStamp(r.cwd,r.files),'模块文件已变化，未派发，请交回主控');
          if(t.artifacts)verifyArtifacts(r,t);
        }
        if(!native&&!fallback){t.worker=process.pid;delete t.bridgePid}
      }
      if(stage==='review'){
        // Apply the current default to queued cards while preserving explicit limits and extended retries.
        if(!t.fixedTimeout)t.timeoutSeconds=Math.max(t.timeoutSeconds??0,reviewBudget());
        if(!native&&!fallback){t.worker=process.pid;delete t.bridgePid}
      }
      if(stage==='text'){
        t.timeoutSeconds??=textBudget({prompt:r.prompt,dsTask:t.brief});
        if(!fallback)t.worker=process.pid;
        t.textSession='trio_'+t.call;t.textInstruction=textInstruction;delete t.bridgePid;
      }
      delete t.requestHash;delete t.ended;
      if(fallback){
        if(stage==='plan'||stage==='write')t.requestHash=hash(buildArgs(r,t).task);
        add(r,'已切换至原生 MCP · '+t.mcp,t.owner);
      }
      if(native)t.native=stage==='module'&&t.reviewSession?t.reviewSession:'trio_'+t.call;
      const action=t.planOnly?'只读分析':({plan:'只读规划',write:'编写与初测',review:'只读审阅',text:'文本复核',module:t.title})[stage];
      const summary=t.brief||t.summary;
      const model=t.owner==='deepseek'?(t.model??dsDefaults.model):t.model;
      const effort=t.effort??'high';
      const limit=watchDelivery(t)?' · 初始 15 分钟，有文件进展最多 45 分钟':t.timeoutSeconds?' · 限时 '+t.timeoutSeconds+' 秒':'';
      if(!t.waitNoted||!schedule?.token)add(r,action+'已派发'+(model?' · '+model+(effort&&!model.endsWith('-'+effort)?' / '+effort:''):'')+limit+(summary?' · '+summary:''),t.owner);
      else add(r,'调度就绪 · '+action+'已派发'+limit,t.owner);
    },key);
  }
  // The host consumes this once, only after checking tool availability. No
  // command that merely reads the board can return another dispatch.
  fallback(id,key){
    assert(key,'缺少回退步骤');
    const r=this.claim(id,false,key,true),t=byId(r,key);
    const args=t.id==='build'?buildArgs(r,t):t.id==='text'?textArgs(r,t):{
      cwd:r.cwd,prompt:t.id==='module'?modulePrompt(r,t):reviewPrompt(r),mode:'review',
      model:t.model,timeout:t.timeoutSeconds,
      ...(!t.model?.endsWith('-'+t.effort)?{reasoning_effort:t.effort}:{})};
    return {...this.view(r),dispatch:{call:t.call,tool:t.mcp,arguments:args}};
  }
  receiveMcp(id,call,receipt){
    const r=this.read(id),t=current(r);
    assert(call&&t?.call===call&&t.mcp&&t.mcp===fallbackTool(r,t),'没有匹配的 MCP 调用');
    if(t.id==='build')return this.attach(id,receipt?.jobId);
    if(t.id==='text'){
      assert(typeof receipt?.ok==='boolean'&&(!receipt.ok||receipt.model===t.model||
        (t.model==='deepseek-flash'&&/^deepseek-(?:v[\d.]+-)?flash(?:[-.][a-z0-9]+)*$/i.test(receipt.model)))&&
        (receipt.session_id==null||receipt.session_id===t.textSession),'文本回执与任务不符');
      return this.settle(id,call,{ok:receipt.ok,reply:receipt.reply,usage:receipt.usage,error:receipt.error});
    }
    assert(receipt?.agent==='antigravity'&&receipt.mode==='review'&&typeof receipt.cwd==='string'&&
      path.isAbsolute(receipt.cwd)&&path.relative(receipt.cwd,r.cwd)===''&&
      ['success','failed','timeout'].includes(receipt.status),'反重力 MCP 回执与任务不符');
    const {status,reply,error,usage}=receipt;
    return this.settle(id,call,{status,reply,error,usage,directWrite:false});
  }
  // The Antigravity terminal may be unable to launch Python directly. Hand a
  // scoped read-only request to the original host's registered MCP client.
  async scheduledNative(id){
    const busy=await this.api.bridgeBusy?.();
    const room=this.claim(id,true,undefined,false,{busy}),t=current(room);
    const ready=t.state==='queued'?await this.waitPeer(id,t.id,t.call,true):room;
    const task=byId(ready,t.id);
    if(task.call!==t.call||!task.native)return this.view(ready);
    return this.nativeReview(id,ready);
  }
  nativeReview(id,reserved){
    const room=reserved??this.claim(id,true),t=current(room);
    return {...this.view(room),dispatch:{tool:'codex_bridge/agent_codex',arguments:{
      cwd:room.cwd,prompt:t.id==='module'?modulePrompt(room,t):reviewPrompt(room),mode:'review',model:t.model??'gpt-6.3-astra',reasoning_effort:t.effort??'high',session_id:t.native,timeout:t.timeoutSeconds}}};
  }
  receiveReview(id,receipt){
    const r=this.read(id),t=current(r);
    assert(r.host==='antigravity'&&['review','module'].includes(t?.id)&&t.call&&t.native&&t.owner==='codex','无本机待回交的审阅或模块');
    assert(receipt?.session_id===t.native&&receipt.agent==='codex'&&receipt.mode==='review'&&
      typeof receipt.cwd==='string'&&path.isAbsolute(receipt.cwd)&&path.relative(receipt.cwd,r.cwd)==='','审阅回执与任务不符');
    assert(['success','failed','timeout'].includes(receipt.status),'原审阅终态未知');
    if(receipt.status==='success'){
      assert(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(receipt.thread_id)&&
        typeof receipt.reply==='string'&&receipt.reply.trim(),'缺少 Codex 会话或回复');
      if(this.api.reviewThread)assert(this.api.reviewThread(r.cwd,t.native)===receipt.thread_id,'本机桥接登记的 Codex 线程与回执不符');
    }
    if(t.id==='module'){
      if(receipt.status==='success'){
        assert(receipt.resumed===(t.round>1)&&(!t.conversation||t.conversation===receipt.thread_id),'未核实原 Codex 模块会话');
        const fingerprint=hash(JSON.stringify([receipt.thread_id,receipt.reply,receipt.elapsed_seconds]));
        assert(!t.turns?.some(x=>x.receiptHash===fingerprint),'重复的模块回执');
        return this.settle(id,t.call,{...receipt,conversation:receipt.thread_id,directWrite:false,receiptHash:fingerprint});
      }
      return this.settle(id,t.call,{status:receipt.status,error:receipt.error});
    }
    return this.settle(id,t.call,receipt);
  }
  moduleProgress(id,call,{file,kind,elapsed,deadline}){
    return this.change(id,(r,t)=>{
      assert(call&&t?.call===call&&t.state==='running'&&watchDelivery(t),'进度与本轮不符');
      assert(r.files.includes(file)&&kind===(t.directWrite?'written':'generating')&&
        Number.isInteger(elapsed)&&elapsed>=0&&elapsed>(t.progress?.elapsed??-1)&&elapsed<t.progressLimit&&
        deadline===Math.min(t.progressLimit,Math.max(t.timeoutSeconds,elapsed+600)),'无效的文件进度');
      t.progress={kind,file,elapsed,deadline,at:clock()};
      const action=kind==='written'?'目标内容已写入':'正在生成文件内容，尚未落盘';
      add(r,action+' · '+file+' · 本轮限时 '+Math.floor(deadline/60)+' 分 '+deadline%60+' 秒',t.owner);
    },'module');
  }
  settleModule(r,t,res){
    const fail=msg=>{t.state='failed';t.result=clean(msg);add(r,t.result,t.owner)};
    t.call=null;t.ended=clock();delete t.worker;delete t.bridgePid;
    const entry={round:t.round,started:t.started,ended:t.ended,status:res.status,
      promptBytes:Buffer.byteLength(modulePrompt(r,t)),usage:peerUsage(res.usage)};
    if(t.progress)entry.progress=t.progress;
    const single=!!t.mcp;
    if(single){entry.transport=t.mcp;delete t.mcp}
    if(t.native){t.reviewSession=t.native;delete t.native;entry.receiptHash=res.receiptHash}
    (t.turns??=[]).push(entry);
    if(res.status!=='success'){
      t.canRetry=res.status==='authorization_required';
      return fail(res.error||'模块未成功，未自动重发');
    }
    try{
      if(!single){
        assert(typeof res.conversation==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(res.conversation),'未核实对端会话编号');
        assert(res.resumed===(t.round>1)&&(!t.conversation||t.conversation===res.conversation),'对端未续接原会话，已拒绝回执');
        assert(!this.list().some(x=>x.id!==r.id&&byId(x,'module')?.conversation===res.conversation),'该会话已绑定其他任务');
      }
      assert(typeof res.reply==='string'&&res.reply.trim()&&res.reply.length<=1024*1024,'模块回执为空或过大');
      assert(res.directWrite===(!!t.directWrite&&t.round>1),'回执与写入授权不符');
      if(!t.textOnly&&!res.directWrite)assert(t.baseline===fileStamp(r.cwd,r.files),'等待期间文件已变化，拒绝写入');
      t.conversation=res.conversation;entry.resumed=res.resumed;
      if(res.cliProfile)t.cliProfile=res.cliProfile;
      if(t.textOnly){
        assert(res.reply.length<=32768,'文本回执超过 32768 字符，请分文件交付');
        t.result=redact(res.reply);t.state='done';delete t.feedback;
        add(r,'执行结果已交回，待主控审核',t.owner);
      }else if(t.round===1&&!t.share&&!single){
        t.result=clean(res.reply);entry.summary=t.result.slice(0,260);
        t.state='ready';t.round=2;t.title='模块交付 · 第 2 轮';delete t.started;delete t.ended;
        add(r,'第 1 轮规划完成 · '+entry.summary,t.owner);
      }else{
        const delivered=deliver(r,t,res.reply,this.store??path.join(r.cwd,'.local'));
        Object.assign(t,delivered);
        t.state='done';t.baseline=fileStamp(r.cwd,r.files);delete t.feedback;
        entry.artifacts=t.artifacts;entry.root=t.outputRoot;
        if(t.reused?.length)entry.reused=t.reused;
        if(t.edited?.length)entry.edited=t.edited;
        add(r,(single?'原生 MCP 单次交付':'原会话第 '+t.round+' 轮已交付')+' · '+t.changes.join('、'),t.owner);
      }
    }catch(error){
      entry.status='invalid';fail(error.message);
    }
  }
  settle(id,call,res){
    return this.change(id,r=>{
      const t=r.tasks.find(x=>x.call===call);
      assert(call&&t?.call===call,'已忽略旧调用回执');
      assert(t.state!=='queued','排队任务尚未派发');
      delete t.waitNoted;
      if(t.id==='module')return this.settleModule(r,t,res);
      const ds=t.owner==='deepseek';
      if(t.id==='build'){
        assert(t.job&&res.jobId===t.job&&res.mode===t.stage&&res.workspace&&path.resolve(res.workspace).toLowerCase()===r.cwd.toLowerCase(),'作业身份不一致');
        assert(['succeeded','failed','interrupted','timed_out','cancelled','scope_violation','no_changes'].includes(res.status)&&!res.recoveryPending,'未确认作业终态');
      }
      if(ds)recordUsage(r,t,res);
      if(t.id==='text'){delete t.worker;delete t.bridgePid;delete t.textSession;delete t.textInstruction}
      if(res.restored)add(r,'已核对原文本会话并找回应答，未重新发送','deepseek');
      if(t.id==='review'){t.parallelCall=t.call;t.peerUsage=peerUsage(res.usage);delete t.worker;delete t.bridgePid}
      if(t.native){t.reviewSession=t.native;t.reviewThread=res.thread_id;delete t.native;}
      t.call=null;t.ended=clock();delete t.mcp;
      const changes=res.actualChanges;
      if(changes)t.changes=changes.files?.map(x=>x.path)??[];
      if(t.state==='stopping'||(ds&&!approved(r))){
        add(r,'原请求已结束 · '+res.status+'，需检查现有改动',t.owner);reroute(r,t);return;
      }
      const ok=t.id==='review'?res.status==='success':t.id==='text'?res.ok===true:res.status==='succeeded';
      if(!ok){
        t.state='failed';t.result=clean(res.error?.message??res.error??'任务未成功');
        if(t.id==='review'&&(res.status==='timeout'||reviewTimeoutMessage.test(t.result))){
          t.failureKind='timeout';
          t.result=timedOut(Number(reviewTimeoutMessage.exec(t.result)?.[1]??t.timeoutSeconds??180),res.outerTimeout===true);
        }
        add(r,t.result,t.owner);return;
      }
      if(t.id==='review'||t.id==='text'){
        const reply=typeof res.reply==='string'?redact(res.reply):'';
        if(!reply.trim()||reply.length>32768){
          t.state='failed';t.result=reply.trim()?'回执超过 32768 字符，请分段处理。未采纳截断结果。':'审阅未返回有效答复';
          add(r,t.result,t.owner);return;
        }
        t.result=reply;
      }else t.result=clean(res.finalSummary??res.reply);
      if(t.id==='text')t.result=finalText(t.brief||r.prompt,t.result);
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
      if((j.codexThreadId||t.mcp&&r.host==='codex')&&j.codexThreadId!==codexId(r))return false;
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
  recoverReview(id){
    const r=this.read(id),t=byId(r,'review')??byId(r,'module');
    if(t?.state==='queued'&&t.call){
      assert(t.worker&&this.api.workersBusy?.(t)===false,'原排队进程仍在运行或身份不明');
      return this.releaseWait(id,t.call,'排队进程已退出，未派发。请由原主控重新确认。');
    }
    assert(r.host==='codex'&&t?.owner==='antigravity'&&t.call&&!t.native&&
      ['running','unknown'].includes(t.state)&&['review','module'].includes(t.stage),'无可核对的本地反重力调用');
    assert(overdue(t),'尚在等待审阅回执，禁止重派');
    assert(Number.isSafeInteger(t.worker)&&this.api.workersBusy?.(t)===false,
      '原审阅进程仍在运行或身份不明，禁止重派');
    return this.settle(id,t.call,{status:'interrupted',error:'原反重力进程已结束，未收到完整回执。未自动重发。'});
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
    let result;
    try{
      if(t.state==='stopping')await this.api.ds('deepseek_cancel',{jobId:t.job},undefined,codexId(r));
      result=await this.api.ds('deepseek_status',{jobId:t.job,waitSeconds:120},undefined,codexId(r));
    }catch(error){
      // A missing launcher is never a reason to start an existing job again.
      if(!error.transportUnavailable)throw error;
      try{result=this.api.jobFile(t.job,'result.json')}
      catch{throw Error('原作业 '+t.job+' 请由主控通过原生 MCP '+(t.state==='stopping'?'deepseek_cancel 后':'')+'查询 deepseek_status，再 poll。禁止重发')}
    }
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
    let r=this.claim(id,false,key,false,{}),t=key?byId(r,key):current(r);
    const fresh=this.read(id);
    if(t.owner==='deepseek'&&(!approved(fresh)||fresh.epoch!==r.epoch)){
      return this.change(id,(s,a)=>{assert(a.call===t.call,'旧调用');reroute(s,a)},t.id);
    }
    let response;
    try{
      if(t.id==='review'||t.id==='module'){
        const token=t.call,step=t.id;
        const onStart=pid=>this.change(id,(s,item)=>{
          assert(item.call===token&&item.owner===t.owner&&item.state==='running','审阅调用已变化');
          item.bridgePid=pid;
        },t.id);
        for(;;){
          if(t.state==='queued'){
            r=await this.waitPeer(id,step,token);
            t=byId(r,step);
            if(t?.call!==token||t.state!=='running')return r;
          }
          response=t.id==='review'?await this.api.review(t.owner,r.cwd,reviewPrompt(r),t.model,t.effort,t.timeoutSeconds,onStart):
            await this.api.moduleTurn({cwd:r.cwd,model:t.model,effort:t.effort,round:t.round,
              conversation:t.conversation,cliProfile:t.cliProfile,timeout_seconds:t.timeoutSeconds,directWrite:!!t.directWrite&&t.round>1,
              ...(watchDelivery(t)?{watch:{limit:t.progressLimit,files:r.files},share:t.share}:{}),
              prompt:modulePrompt(r,t)},onStart,p=>this.moduleProgress(id,token,p));
          // Only a trusted pre-launch lock refusal can return to the front.
          if(response?.status!=='delegation_blocked'||response.reply||response.usage)break;
          r=this.change(id,(s,item)=>{
            assert(item.call===token&&item.state==='running'&&!item.progress,'原调用已有进展，禁止重派');
            this.queuePeer(s,item,0);
          },step);
          t=byId(r,step);
          await new Promise(resolve=>setTimeout(resolve,750));
        }
      }
      else if(t.id==='text')response=await this.api.ds('ask_deepseek',textArgs(r,t),
        pid=>this.change(id,(s,item)=>{
          assert(item.call===t.call&&approved(s)&&s.epoch===r.epoch,'文本调用已停用或变化');
          item.bridgePid=pid;
        },'text'));
      else{
        const args=buildArgs(r,t);
        const before=this.change(id,(s,item)=>{
          assert(item.call===t.call,'调用已经变更');
          if(!approved(s)||s.epoch!==r.epoch)reroute(s,item);
          else item.requestHash=hash(args.task);
        },t.id);
        if(!approved(before)||before.epoch!==r.epoch)return before;
        const job=await this.api.ds('deepseek_start',args,undefined,codexId(r));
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
        if(error.rejected&&!item.job&&!item.bridgePid){
          item.call=null;item.state='failed';item.ended=clock();item.result=clean(error.message);
          if(item.id==='text')s.unsentText=(s.unsentText??0)+1;
          if(item.id==='module')item.canRetry=true;
          if(error.transportUnavailable===true)item.fallbackTool=fallbackTool(s,item);
          delete item.worker;delete item.bridgePid;
          if(item.owner==='deepseek'&&s.grant==='off')reroute(s,item);
        }
        else if(item.state!=='stopping')item.state='unknown';
        add(s,clean(error.message)+' · '+(item.call?'请核对原调用，禁止重派':item.fallbackTool?'未发起，可用原生 MCP':'未发起'),t.owner);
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
      if(!['running','queued','done'].includes(review.state))return r;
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
    const started=r.events.filter(e=>e.actor==='deepseek'&&/^(作业已启动 · |已找回原作业 · |文本复核已派发)/.test(e.msg)).length-
      (r.unsentText??0);
    const running=r.tasks.filter(x=>x.call),live=dsBuild(r);
    const pending=running.some(x=>x.owner==='deepseek');
    const missing=Math.max(0,started-(pending?1:0)-r.usage.length,(r.attempts??[]).filter(a=>!a.usage).length);
    const events=missing&&!r.events.some(e=>e.msg.startsWith('本阶段未回报用量'))?
      [...r.events,{at:r.updated,actor:'deepseek',msg:'有 '+missing+' 个阶段未回报用量，累计仅含已回报部分'}]:r.events;
    const heartbeat=live?.job?this.api.heartbeat?.(live.job):null;
    const age=Date.now()-Date.parse(heartbeat?.at);
    // A missing or stale five-second lease is an observation gap, never proof of termination.
    const observation=!live?.job?null:!Number.isFinite(age)?'unavailable':age>30000?'stale':'recent';
    const stale=running.filter(x=>['text','review','module'].includes(x.id)&&overdue(x)).map(x=>x.id);
    const phase=!t?'已验收':running.some(x=>x.state==='stopping')?'终止待确认':stale.length||running.some(x=>x.state==='unknown')?'待核对原调用':running.some(x=>x.state==='queued')?'等待调度':running.length>1?'并行中':running.length?'运行中':t.state==='failed'?'任务失败':t.state==='planned'?'计划待主控复核':t.call?'运行中':t.owner==='deepseek'&&!approved(r)?'等待 DS 授权':t.id==='accept'?'待主控验收':t.owner===r.host?'待主控处理':'待派发';
    return {id:r.id,title:r.title,host:r.host,thread:r.thread,workspace:r.cwd,rev:r.rev,phase,grant:r.grant,blocked:r.blocked,files:r.files,estimate:r.estimate,usage:r.usage.length?usage:null,events,updated:r.updated,
      usageComplete:missing?false:pending||!r.usage.length?null:true,usageMissing:missing,attempts:r.attempts??[],
      awaitingReview:t?.native?{session_id:t.native,tool:'codex_bridge/agent_codex'}:undefined,
      awaitingMcp:t?.mcp?{call:t.call,tool:t.mcp}:undefined,
      remember:this.defaultGrant(r),members:r.members??[],heartbeat,observation,
      tasks:r.tasks.map(({plan,call,baseline,requestHash,parallelCall,worker,bridgePid,queueNo,waitNoted,textSession,textInstruction,cliProfile,...a})=>({...a,digest:plan?.digest,active:!!call,current:!!call||t?.id===a.id,
        ...(call&&a.state==='running'&&watchDelivery(a)?{title:a.progress?(a.progress.kind==='written'?'已写入':'生成中')+' · '+a.progress.file:
          a.directWrite?'等待目标文件改动':'等待文件内容回传'}:{}),
        ...(a.id==='module'?{cache:moduleCache(a.turns)}:{}),
        ...(a.id==='review'&&a.state==='failed'&&reviewTimeoutMessage.test(a.result)?
          {failureKind:'timeout',result:timedOut(Number(reviewTimeoutMessage.exec(a.result)[1]))}:{}),
        observation:call&&stale.includes(a.id)?'stale':call&&a.id===live?.id?observation:null,
        blockedBy:a.needs.filter(dep=>!r.tasks.some(x=>x.id===dep&&x.state==='done'))}))};
  }
}
