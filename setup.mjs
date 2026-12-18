// Generate local, absolute entry points only after an explicit --apply.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';

export function setup(args,{home=os.homedir(),root=import.meta.dirname}={}){
  const [target,...flags]=args;
  if(!['codex','antigravity','both'].includes(target)||flags.some(x=>!['--apply','--sidecar'].includes(x))||
    (target==='codex'&&flags.includes('--sidecar')))
    throw Error('node setup.mjs codex|antigravity|both [--sidecar] [--apply]');
  const apply=flags.includes('--apply'),entries=[];
  const panel=path.join(root,'Trio.exe'),cli=path.join(root,'trio.mjs'),doc=path.join(root,'README.md');
  const gem=path.join(home,'.gemini','config');
  const template=fs.readFileSync(path.join(root,'skills','SKILL.template.md'),'utf8');
  const hosts=target==='both'?['codex','antigravity']:[target];
  for(const host of hosts){
    const codex=host==='codex';
    const vars={host,cli,doc,label:codex?'Codex':'反重力',rules:codex?'AGENTS.md':'GEMINI.md',
      review:codex?'对端评审默认最新 Neon High，简单任务用最新 Helium High。':
      '对端评审默认最新可用 Astra High。收到 dispatch 后用 codex_bridge/agent_codex 原样执行一次 dispatch.arguments，核对真实回执后 receive-review。用户明确允许发送给 DS 的纯文本任务可用 textReview=true 和 files=[]。'};
    entries.push({file:path.join(codex?path.join(home,'.codex'):gem,'skills','trio','SKILL.md'),
      body:template.replace(/{{(\w+)}}/g,(_,key)=>vars[key])});
  }
  if(flags.includes('--sidecar'))entries.push({file:path.join(gem,'sidecars','trio-monitor','sidecar.json'),
    body:JSON.stringify({command:panel,args:['--antigravity-button'],display_name:'Trio',
      description:'Show the Trio board next to the Antigravity usage monitor.',has_web_ui:false},null,2)+'\n'});
  // Check every target before writing any file. Existing customizations are never overwritten.
  for(const entry of entries){
    const st=fs.lstatSync(entry.file,{throwIfNoEntry:false});
    entry.status=!st?'new':st.isFile()&&fs.readFileSync(entry.file,'utf8')===entry.body?'current':'conflict';
  }
  if(apply){
    if(entries.some(e=>e.status==='conflict'))throw Error('已有不同的技能或启动配置，未写入。请先运行不带 --apply 的预览。');
    if(![panel,cli,doc].every(f=>fs.existsSync(f)))throw Error('请先在完整源码目录中构建 Trio.exe');
    for(const entry of entries.filter(e=>e.status==='new')){
      fs.mkdirSync(path.dirname(entry.file),{recursive:true});
      fs.writeFileSync(entry.file,entry.body,{flag:'wx'});
      entry.status='created';
    }
  }
  return entries.map(({file,status})=>({file,status}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(setup(process.argv.slice(2)),null,2))}
  catch(error){console.error(error.message);process.exitCode=1}
}
