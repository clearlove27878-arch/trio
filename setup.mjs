// Generate local, absolute entry points only after an explicit --apply.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';

export function renderEntries(args,{home=os.homedir(),root=import.meta.dirname,source=root}={}){
  const [target,...flags]=args;
  if(!['codex','antigravity','both'].includes(target)||flags.some(x=>!['--apply','--sidecar'].includes(x))||
    (target==='codex'&&flags.includes('--sidecar')))
    throw Error('node setup.mjs codex|antigravity|both [--sidecar] [--apply]');
  const entries=[];
  const panel=path.join(root,'Trio.exe'),cli=path.join(root,'trio.mjs'),doc=path.join(root,'README.md');
  const gem=path.join(home,'.gemini','config');
  const template=fs.readFileSync(path.join(source,'skills','SKILL.template.md'),'utf8');
  const hosts=target==='both'?['codex','antigravity']:[target];
  for(const host of hosts){
    const codex=host==='codex';
    const vars={host,cli,doc,label:codex?'Codex':'反重力',rules:codex?'AGENTS.md':'GEMINI.md',
      peer:codex?'反重力模型（如 Gemini、Neon、Helium、Hydrogen）':'Codex 模型（如 Astra、Luna）',
      fallback:codex?'反重力走 `antigravity_bridge/ask_antigravity`（单次，不续接），DS 走 `deepseek_harness/deepseek_start`。':
      'Codex 走 `codex_bridge/agent_codex`，DS 编码走 `deepseek_harness/deepseek_start`，已获外发许可的 DS 纯文本走 `deepseek_MCP/ask_deepseek`。',
      review:codex?'默认最新 Neon High，简单任务用最新 Helium High。模块交付省略 reviewTask。直写仅限 prepare 授权的独占空目录。':
      '默认最新可用 Astra High。仅明确获准外发的纯文本可用 textReview=true 和 files=[]。',
      consent:codex?'仅本对话明确要求 DS 才用 deepseek_consent 开启，已授权不重复询问。停用先关闭对话开关。':
      '已获本任务授权用 allow，否则等面板授权，至多问一次。仅用户可开项目免询问。',
      native:codex?'':'仅当 dispatch.tool 为 codex_bridge/agent_codex 时原样执行一次 dispatch.arguments，核对 thread_id 与 resumed 后将真实回执交 receive-review。'};
    entries.push({file:path.join(codex?path.join(home,'.codex'):gem,'skills','trio','SKILL.md'),
      body:template.replace(/{{(\w+)}}/g,(_,key)=>vars[key])});
  }
  if(flags.includes('--sidecar'))entries.push({file:path.join(gem,'sidecars','trio-monitor','sidecar.json'),
    body:JSON.stringify({command:panel,args:['--antigravity-button'],display_name:'Trio',
      description:'Show the Trio board next to the Antigravity usage monitor.',has_web_ui:false},null,2)+'\n'});
  return entries;
}
export function setup(args,options={}){
  const root=options.root??import.meta.dirname;
  const entries=renderEntries(args,options);
  const apply=args.includes('--apply');
  // Check every target before writing any file. Existing customizations are never overwritten.
  for(const entry of entries){
    const st=fs.lstatSync(entry.file,{throwIfNoEntry:false});
    entry.status=!st?'new':st.isFile()&&fs.readFileSync(entry.file,'utf8')===entry.body?'current':'conflict';
  }
  if(apply){
    if(entries.some(e=>e.status==='conflict'))throw Error('已有不同的技能或启动配置，未写入。请先运行不带 --apply 的预览。');
    if(!['Trio.exe','trio.mjs','README.md'].every(f=>fs.existsSync(path.join(root,f))))throw Error('请先在完整源码目录中构建 Trio.exe');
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
