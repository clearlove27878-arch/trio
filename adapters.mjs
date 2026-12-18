import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {connect} from 'node:net';
import {homedir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {existsSync, readFileSync, readdirSync, realpathSync, lstatSync} from 'node:fs';

const base=path.join(homedir(),'Documents','Codex','tools','deepseek-bridge');
const textPath=path.join(homedir(),'.gemini','config','deepseek-mcp','server.mjs');
const bridge=path.join(homedir(),'AppData','Local','CodexAntigravityBridge');
// An unclassified bridge failure can occur after the worker was spawned.
// Only explicit pre-launch failures may release the reservation immediately.
const preflight=new Set(('invalid_arguments invalid_scope invalid_workspace invalid_session_id invalid_path session_unknown '+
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
    antigravityPlugin:existsSync(path.join(gem,'plugins','usage-monitor','plugin.json')),sidecar,
    workflow:existsSync(path.join(dir,'README.md'))&&existsSync(path.join(dir,'trio.mjs')),
    codexSkill:wired(path.join(homedir(),'.codex','skills','trio','SKILL.md'),'codex'),
    antigravitySkill:wired(path.join(gem,'skills','trio','SKILL.md'),'antigravity'),
    reviewBridge:[path.join(bridge,'.venv','Scripts','python.exe'),path.join(gem,'codex-bridge','bridge.py'),
      path.join(homedir(),'Documents','Codex','tools','antigravity-bridge','bridge.py'),path.join(dir,'review.py')].every(existsSync),
    dsHarness:existsSync(path.join(base,'server.mjs')),dsText:existsSync(textPath)
  };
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
export async function inspectText({session,started,expected,worker,bridgePid}){
  for(const pid of [worker,bridgePid]){
    if(pid==null)continue;
    if(!Number.isSafeInteger(pid)||pid<=0)throw Error('文本进程标识异常');
    try{process.kill(pid,0);return {busy:true}}
    catch(e){if(e.code!=='ESRCH')throw Error('无法确认文本进程已结束')}
  }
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
function talk(exe,args,payload,rpc,timeout,onStart){
  return new Promise((resolve,reject)=>{
    let settled=false;
    const child=spawn(exe,args,{cwd:import.meta.dirname,windowsHide:true,stdio:['pipe','pipe','pipe'],shell:false});
    const finish=(err,val)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);child.stdin.end();
      if(err)reject(err);else resolve(val);
    };
    const timer=setTimeout(()=>{finish(Error('等待桥接超时，需核对原任务'));child.kill()},timeout);
    child.on('error',e=>finish(Object.assign(Error('桥接无法启动 '+(e.code??'')),{rejected:!child.pid})));
    child.on('close',()=>finish(Error('桥接未返回有效回执')));
    child.stderr.resume();
    child.stdin.on('error',()=>finish(Error('桥接通信中断')));
    createInterface({input:child.stdout}).on('line',s=>{
      try{
        const v=JSON.parse(s);
        if(!rpc)return finish(null,v);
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
    if(rpc){
      for(const o of [{id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'trio',version:'1'}}},{method:'notifications/initialized'}, {id:2,method:'tools/call',params:payload}])
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
    }else child.stdin.end(JSON.stringify(payload));
  });
}
export function ds(name,args,onStart){
  const server=name==='ask_deepseek'?textPath:path.join(base,'server.mjs');
  if(!existsSync(server))throw Object.assign(Error('DS 桥未安装'),{rejected:true});
  return talk(process.execPath,[server],{name,arguments:args},true,240000,onStart);
}
export function review(target,cwd,prompt,model,effort){
  const python=path.join(bridge,'.venv','Scripts','python.exe');
  return talk(python,['-I','-B',path.join(import.meta.dirname,'review.py')],{target,cwd,prompt,model,effort},false,200000);
}
