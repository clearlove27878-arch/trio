import {spawn,execFile} from 'node:child_process';
import {reviewBudget,outerWaitMs,textWaitMs,harnessWaitMs,maxModuleSeconds} from './planner/limits.mjs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {connect} from 'node:net';
import {homedir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {existsSync, readFileSync, readdirSync, realpathSync, lstatSync} from 'node:fs';

const base=path.join(homedir(),'Documents','Codex','tools','deepseek-bridge');
const loadLocal=createRequire(import.meta.url);
export function codexConsent(thread){
  if(!thread || thread!==process.env.CODEX_THREAD_ID)return false;
  try{return loadLocal(path.join(base,'lib','codex-consent.mjs')).isEnabled(base,thread)}
  catch{return false}
}
const textPath=path.join(homedir(),'.gemini','config','deepseek-mcp','server.mjs');
const bridge=path.join(homedir(),'AppData','Local','CodexAntigravityBridge');
// An unclassified bridge failure can occur after the worker was spawned.
// Only explicit pre-launch failures may release the reservation immediately.
const preflight=new Set(('codex_consent_required codex_thread_missing subagent_blocked invalid_arguments invalid_scope invalid_workspace invalid_session_id invalid_path session_unknown '+
  'invalid_credential settings_missing settings_invalid workspace_busy workspace_not_registered workspace_unreadable workspace_symlink '+
  'forbidden_workspace reparse_path profile_missing dsh_incompatible dsh_not_found dsh_unrecognized_launcher '+
  'worker_missing worker_spawn_failed baseline_too_large backup_too_large dirty_scope_conflict compatibility_blocked '+
  'api_model_mismatch api_probe_failed git_status_failed git_unavailable_in_repo lock_busy lock_failed').split(' '));
export function installation(){
  const dir=import.meta.dirname,gem=path.join(homedir(),'.gemini','config');
  const panel=path.join(dir,'Trio.exe');
  const wired=(file,host)=>{
    try{
      const skill=readFileSync(file,'utf8').replaceAll('/','\\').toLowerCase();
      return skill.includes(path.join(dir,'trio.mjs').toLowerCase())&&
        skill.includes(path.join(dir,'README.md').toLowerCase())&&skill.includes('host="'+host+'"');
    }catch{return false}
  };
  let sidecar=false;
  try{
    const data=JSON.parse(readFileSync(path.join(gem,'sidecars','trio-monitor','sidecar.json'),'utf8').replace(/^\uFEFF/,''));
    sidecar=path.relative(panel,data.command)===''&&data.args?.[0]==='--antigravity-button';
  }catch{}
  return {
    panel:existsSync(panel),codexMonitor:existsSync(path.join(dir,'..','CodexMonitor','CodexMonitor.exe')),
    sidecar,
    workflow:['README.md','trio.mjs','module-files.mjs','module_turn.py'].every(name=>existsSync(path.join(dir,name))),
    codexSkill:wired(path.join(homedir(),'.codex','skills','trio','SKILL.md'),'codex'),
    antigravitySkill:wired(path.join(gem,'skills','trio','SKILL.md'),'antigravity'),
    reviewBridge:[path.join(bridge,'.venv','Scripts','python.exe'),path.join(gem,'codex-bridge','bridge.py'),
      path.join(homedir(),'Documents','Codex','tools','antigravity-bridge','bridge.py'),path.join(dir,'review.py')].every(existsSync),
    dsHarness:['server.mjs','lib/codex-consent.mjs','settings.json','guard.mjs'].every(f=>existsSync(path.join(base,f))),
    dsText:existsSync(textPath)&&existsSync(path.join(path.dirname(textPath),'lib','guard-hook.mjs'))
  };
}
// File presence is not proof of sign-in. Never read credentials or run a paid probe.
export function readiness(){
  const gem=path.join(homedir(),'.gemini','config');
  const json=file=>{try{return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''))??{}}catch{return {}}};
  const launch=json(path.join(gem,'codex-bridge','launch.json'));
  const ds=json(path.join(base,'settings.json'));
  const file=f=>typeof f==='string'&&path.isAbsolute(f)&&existsSync(f);
  const shared=file(ds.credentialFile);
  return {codexCLI:file(launch.codex),antigravityCLI:file(launch.antigravity),harnessCLI:file(ds.dshCli),
    harnessCredentialFile:shared,textCredentialFile:file(path.join(gem,'deepseek-mcp','secrets','deepseek.dpapi'))||
      file(path.join(base,'secrets','deepseek.dpapi')),
    registeredProjects:Array.isArray(ds.allowedWorkspaces)?ds.allowedWorkspaces.length:0,
    antigravityUsagePlugin:existsSync(path.join(gem,'plugins','usage-monitor','plugin.json')),
    loginVerified:false};
}
export function reviewThread(cwd,session){
  let sessions;
  try{sessions=JSON.parse(readFileSync(path.join(bridge,'sessions.json'),'utf8'))}
  catch{throw Error('暂时无法核对本机桥接记录，请保留回执稍后重试')}
  const key=['codex',path.normalize(cwd).toLowerCase(),'shared',session];
  for(const [k,v] of Object.entries(sessions)){
    let parts;
    try{parts=JSON.parse(k)}catch{continue}
    if(Array.isArray(parts)&&parts.length===4&&parts.every((p,i)=>p===key[i]))return v;
  }
  return null;
}
export function jobIds(started){
  const since=started.replace(/\D/g,'').slice(0,14);
  return readdirSync(path.join(base,'state','jobs')).filter(s=>/^\d{14}-[a-f\d]{16}$/.test(s)&&s.slice(0,14)>=since);
}
export function jobFile(id,filename='job.json'){
  if(!/^\d{14}-[a-f\d]{16}$/.test(id)) throw Error('作业标识错误');
  return JSON.parse(readFileSync(path.join(base,'state','jobs',id,filename),'utf8'));
}
export function heartbeat(id){
  try{const lease=jobFile(id,'lease.json'); return {phase:lease.phase,at:lease.heartbeatAt}}catch{return null}
}
// The installed text bridge holds an OS lock for the entire request and commits
// a complete turn before sending its result. Never start a model to inspect it.
export function workersBusy({worker,bridgePid}){
  for(const pid of [worker,bridgePid]){
    if(pid==null)continue;
    if(!Number.isSafeInteger(pid)||pid<=0)throw Error('进程标识异常');
    try{process.kill(pid,0);return true}
    catch(e){if(e.code!=='ESRCH')throw Error('无法确认进程已结束')}
  }
  return false;
}
export async function inspectText({session,started,expected,worker,bridgePid}){
  if(workersBusy({worker,bridgePid}))return {busy:true};
  const dir=realpathSync(path.join(path.dirname(textPath),'.sessions'));
  const digest=s=>createHash('sha256').update(s).digest('hex');
  const name=digest(session),key=digest((process.platform==='win32'?dir.toLowerCase():dir)+'\0'+name);
  const address=process.platform==='win32'?'\\\\.\\pipe\\deepseek-mcp-'+key:'\0deepseek-mcp-'+key;
  const busy=await new Promise((resolve,reject)=>{
    const socket=connect(address);
    socket.setTimeout(1200);
    socket.once('timeout',()=>{socket.destroy();reject(Error('无法核对文本会话锁'))});
    socket.once('connect',()=>{socket.destroy();resolve(true)});
    socket.once('error',e=>['ENOENT','ECONNREFUSED'].includes(e.code)?resolve(false):reject(Error('文本会话锁状态不明')));
  });
  if(busy)return {busy:true};
  const file=path.join(dir,name+'.json'),info=lstatSync(file,{throwIfNoEntry:false});
  if(!info)return {missing:true};
  if(!info.isFile()||info.size>1048576||info.mtimeMs<Date.parse(started)-1000)throw Error('文本会话文件与派发时间不符');
  const state=JSON.parse(readFileSync(file,'utf8'));
  if(state.version!==1||!Array.isArray(state.turns))throw Error('无法校验文本会话格式');
  if(state.prefix===null&&!state.turns.length)return {missing:true};
  const [turn]=state.turns;
  if(state.turns.length!==1||turn?.user!==expected||typeof turn.assistant!=='string'||!turn.assistant.trim())
    throw Error('文本会话和派发内容不一致，不接收回执');
  return {reply:turn.assistant};
}
// Only an absent local launcher can select the host's registered MCP tool.
// A server rejection (including a failed compatibility check) must not do so.
function missingLaunch(code){
  return Object.assign(Error('桥接无法启动 '+(code??'')),{rejected:true,
    transportUnavailable:['ENOENT','ENOTDIR','ENOEXEC'].includes(code)});
}
function entryFile(file){
  try{lstatSync(file)}catch(e){throw missingLaunch(e.code)}
  return file;
}
function talk(exe,args,payload,timeout,onStart){
  return new Promise((resolve,reject)=>{
    let settled=false;
    const child=spawn(exe,args,{cwd:import.meta.dirname,windowsHide:true,stdio:['pipe','pipe','pipe'],shell:false});
    const finish=(err,val)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);child.stdin.end();
      if(err)reject(err);else resolve(val);
    };
    const timer=setTimeout(()=>{finish(Error('等待桥接超时，需核对原任务'));child.kill()},timeout);
    child.on('error',e=>finish(child.pid?Error('桥接进程异常，需核对原任务'):missingLaunch(e.code)));
    child.on('close',()=>finish(Error('桥接未返回有效回执')));
    child.stderr.resume();
    child.stdin.on('error',()=>finish(Error('桥接通信中断')));
    createInterface({input:child.stdout}).on('line',s=>{
      try{
        const v=JSON.parse(s);
        if(v.id!==2)return;
        if(v.error)return finish(Error('MCP 请求被拒绝'));
        const body=v.result.structuredContent??JSON.parse(v.result.content[0].text);
        if(v.result.isError){
          const error=Error(String(body.error?.message??body.error??'调用失败').slice(0,300));
          if(payload.name==='ask_deepseek'&&body.ok===false)return finish(null,body);
          error.rejected=preflight.has(body.error?.code);finish(error);
        }else finish(null,body);
      }catch{finish(Error('回执格式异常'))}
    });
    if(onStart&&child.pid){
      try{onStart(child.pid)}catch(error){child.kill();finish(error);return}
    }
    for(const o of [{id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'trio',version:'1'}}},{method:'notifications/initialized'}, {id:2,method:'tools/call',params:payload}])
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
  });
}
export function ds(name,args,onStart,threadId){
  if(threadId&&['deepseek_start','ask_deepseek'].includes(name)&&!codexConsent(threadId))
    throw Object.assign(Error('当前 Codex 对话未授权 DeepSeek'),{rejected:true});
  const server=name==='ask_deepseek'?textPath:path.join(base,'server.mjs');
  entryFile(server);
  const timeout=name==='ask_deepseek'?textWaitMs(args.timeout_seconds??120):harnessWaitMs;
  return talk(process.execPath,[server],{name,arguments:args,...(threadId?{_meta:{threadId}}:{})},timeout,onStart);
}
export async function bridgeBusy(wait=false){
  const python=path.join(bridge,'.venv','Scripts','python.exe');
  const probe=path.join(import.meta.dirname,'review.py');
  // A reverse-only MCP installation may not have local Python. The native
  // tool and the actual worker still enforce their own lock in all cases.
  if(!existsSync(python)||!existsSync(probe))return false;
  return new Promise((resolve,reject)=>{
    execFile(python,['-I','-B',entryFile(probe),wait?'--wait-idle':'--probe'],{windowsHide:true,timeout:10000},(err,out)=>{
      if(err||!['ready','busy','unavailable'].includes(out.trim()))return reject(Error('桥接占用状态无法核实'));
      resolve(out.trim()==='busy');
    });
  });
}
export function review(target,cwd,prompt,model,effort,timeoutSeconds,onStart){
  const python=path.join(bridge,'.venv','Scripts','python.exe');
  const timeout_seconds=reviewBudget({reviewTimeoutSeconds:timeoutSeconds});
  return runReview(python,['-I','-B',entryFile(path.join(import.meta.dirname,'review.py'))],
    {target,cwd,prompt,model,effort,timeout_seconds},onStart);
}
export function moduleTurn(payload,onStart,onProgress){
  const python=path.join(bridge,'.venv','Scripts','python.exe');
  return runReview(python,['-I','-B',entryFile(path.join(import.meta.dirname,'module_turn.py'))],payload,onStart,onProgress);
}
// Wait for the single-response Python process to close before releasing a call.
export function runReview(exe,args,payload,onStart,onProgress){
  return new Promise((resolve,reject)=>{
    let inputFailed=false;
    const watching=payload.watch?.limit===maxModuleSeconds;
    // A 1 Mi-character module reply can expand sixfold on the ASCII JSON pipe.
    const maxBuffer=(payload.round?8:2)*1024*1024;
    const child=execFile(exe,args,{cwd:import.meta.dirname,windowsHide:true,shell:false,
      timeout:outerWaitMs(watching?maxModuleSeconds:payload.timeout_seconds),maxBuffer,encoding:'utf8'},(err,stdout)=>{
      if(!child.pid)return reject(missingLaunch(err?.code));
      const interrupted=error=>resolve({status:'interrupted',error});
      if(err?.killed&&err.code!=='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        return resolve({status:'timeout',outerTimeout:true,error:'外层桥接等待超时，未收到完整回执'});
      if(err||inputFailed)return interrupted('桥接已退出，未收到有效回执。请核对原任务。');
      let result;
      try{result=JSON.parse(stdout)}catch{}
      if(!result||typeof result.status!=='string')
        return interrupted('桥接回执不完整，未采纳结果');
      resolve(result);
    });
    child.stdin?.on('error',()=>{inputFailed=true});
    if(watching&&onProgress&&child.stderr)createInterface({input:child.stderr}).on('line',line=>{
      if(!line.startsWith('trio-progress '))return;
      // Progress is advisory. A stale receipt or busy panel must not kill a live job.
      try{onProgress(JSON.parse(line.slice(14)))}catch{}
    });
    if(!child.pid)return;
    try{
      onStart?.(child.pid);
      child.stdin.end(JSON.stringify(payload));
    }catch(error){child.kill();reject(error)}
  });
}
