import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';

const cache=path.join(import.meta.dirname,'..','.local','review-models.json');
const idPattern=/^[a-z0-9][a-z0-9_.-]{0,100}$/;
const validId=id=>typeof id==='string'&&idPattern.test(id)&&id.includes('-');
const ttl=6*3600*1000,retry=15*60*1000;
export const efforts=['low','medium','high','xhigh'];
export const dsDefaults=Object.freeze({model:'deepseek-flash',effort:'high'});

export function parseAgy(raw){
  const models=new Map();
  for(const line of stripVTControlCharacters(raw).split(/\r?\n/)){
    const m=/^(\S+)\s+([^\x00-\x1f]{1,120})$/.exec(line.trim());
    if(!m||!validId(m[1]))continue;
    models.set(m[1],{id:m[1],name:m[2].trim()});
  }
  if(!models.size)throw Error('反重力模型清单为空或格式已变化');
  return [...models.values()];
}
export function parseCodex(raw){
  const rows=new Map();
  for(const m of Array.isArray(raw?.models)?raw.models:[]){
    if(!validId(m?.slug)||!m.slug.startsWith('gpt-')||m.visibility==='hide'||m.visibility==='hidden')continue;
    const levels=m.supported_reasoning_levels;
    if(levels!=null&&!Array.isArray(levels))continue;
    const values=(levels??[]).map(e=>typeof e==='string'?e:e?.effort).filter(e=>typeof e==='string'&&e);
    if(levels?.length&&!values.length)continue;
    rows.set(m.slug,{id:m.slug,name:m.slug,efforts:values});
  }
  return [...rows.values()];
}
function readJSON(file){
  try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))}catch{return null}
}
function fetchAG(){
  const configured=readJSON(path.join(os.homedir(),'Documents','Codex','tools','antigravity-bridge','launch.json'))?.antigravity;
  const standard=path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'agy','bin','agy.exe');
  const cli=[configured,standard].find(f=>typeof f==='string'&&path.isAbsolute(f)&&path.basename(f).toLowerCase()==='agy.exe'&&fs.existsSync(f));
  return parseAgy(execFileSync(cli??'agy.exe',['models'],{
    encoding:'utf8',timeout:16000,windowsHide:true,stdio:['ignore','pipe','pipe'],maxBuffer:1024*1024}));
}
function snapshot(file,now){
  const data=readJSON(file),rows=data?.models;
  const checked=Number.isSafeInteger(data?.checked)&&data.checked<=now&&data.checked>0?data.checked:0;
  const models=Array.isArray(rows)?rows.filter(m=>validId(m?.id)&&typeof m.name==='string'&&m.name.trim()&&m.name.length<=120)
    .map(({id,name})=>({id,name})):[];
  const retryAfter=Number.isSafeInteger(data?.retryAfter)&&data.retryAfter<=now+retry?data.retryAfter:0;
  return {checked,models,retryAfter};
}
function save(file,record){
  const tmp=file+'.'+process.pid+'.tmp';
  try{
    fs.writeFileSync(tmp,JSON.stringify(record,null,2),{flag:'wx'});
    fs.renameSync(tmp,file);
  }finally{fs.rmSync(tmp,{force:true})}
}
function stale(data,now){return !data.checked||!data.models.length||now-data.checked>=ttl}
function fallback(data,refresh){
  if(refresh||!data.models.length)throw Error('无法刷新反重力模型清单，请检查 agy models，未派发任务');
  return {...data,warning:'暂时无法刷新，沿用最近一次取得的反重力模型清单'};
}
// Only the lock owner runs agy. A failed query cannot replace known models or extend their TTL.
function update(file,data,now,fetch,refresh){
  if(!refresh&&data.retryAfter>now)return fallback(data,false);
  const lock=file+'.lock';
  let handle;
  try{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    if(now-(fs.statSync(lock,{throwIfNoEntry:false})?.mtimeMs??now)>60000)fs.unlinkSync(lock);
    handle=fs.openSync(lock,'wx');
    data=snapshot(file,now);
    if(!refresh&&!stale(data,now))return data;
    if(!refresh&&data.retryAfter>now)return fallback(data,false);
    let fresh;
    try{
      fresh=fetch();
      if(!Array.isArray(fresh)||!fresh.length)throw Error('empty');
    }catch{
      save(file,{...data,retryAfter:now+retry});
      return fallback(data,refresh);
    }
    const next={checked:now,models:fresh};
    save(file,next);
    return next;
  }catch{
    return fallback(data,refresh);
  }finally{
    if(handle!==undefined){fs.closeSync(handle);fs.rmSync(lock,{force:true})}
  }
}
// The only external command here is 'agy models'. No prompts or conversations.
export function loadCatalog({refresh=false,offline=false,agent='both',file=cache,now=Date.now(),fetch=fetchAG}={}){
  let data=agent==='codex'?{checked:0,models:[]}:snapshot(file,now);
  if(agent!=='codex'&&(refresh||stale(data,now))){
    if(!offline)data=update(file,data,now,fetch,refresh);
    else if(data.models.length)data.warning='离线预演使用已过期的反重力清单';
  }
  const codex=agent==='antigravity'?[]:parseCodex(readJSON(path.join(os.homedir(),'.codex','models_cache.json')));
  return {antigravity:data.models,codex,checked:data.checked,warning:data.warning??'',deepseek:dsDefaults};
}
