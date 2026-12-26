import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {binaryTarget} from './planner/router.mjs';

const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
const hash=s=>createHash('sha256').update(s).digest('hex');
export const contains=(p,q)=>{const rel=path.relative(p,q);return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)};
export function scope(cwd,files){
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
export function fileStamp(cwd,files){
  const buf=Buffer.allocUnsafe(128*1024);
  return hash(JSON.stringify(scope(cwd,files).map(file=>digestFile(path.join(cwd,file),buf))));
}
function digestFile(target,buf=Buffer.allocUnsafe(128*1024)){
  if(!fs.existsSync(target))return null;
  const digest=createHash('sha256'),fd=fs.openSync(target,'r');
  try{let n;while((n=fs.readSync(fd,buf,0,buf.length,null))>0)digest.update(buf.subarray(0,n))}
  finally{fs.closeSync(fd)}
  return digest.digest('hex');
}

// Replies carry data, never commands, and can only fill host-declared paths.
export function validateModule(r){
  assert(fs.realpathSync(r.cwd)===r.cwd,'模块工作区已变化');
  assert(r.files.length>0&&r.acceptance.length>0,'模块需要文件清单和验收条件');
  const names=scope(r.cwd,r.files);
  for(const f of names){
    assert(!/(^|\/)(?:\.github|\.agents|\.vscode|\.idea|\.claude|node_modules|\.git[^/]*|\.npmrc|\.netrc|\.pypirc|\.agent|AGENTS\.md|GEMINI\.md|CLAUDE\.md)(\/|$)|\.(?:pem|key|pfx|exe|dll|lnk|url|reg|msi|com|scr|sys)$/i.test(f),'模块不能交付凭据、宿主配置或可执行程序');
    assert(!names.some(g=>g.toLowerCase().startsWith(f.toLowerCase()+'/')),'文件与目录清单冲突');
    assert(!binaryTarget(f),'模块交付仅支持文本，二进制文件请交主控生成');
  }
}

// Native writing requires a dedicated output folder. No pre-existing originals.
export function exclusive(r,t,after=false){
  if(!t.directWrite)return;
  const expected=new Set(r.files);
  function walk(dir,base=''){
    for(const x of fs.readdirSync(dir,{withFileTypes:true})){
      const name=base+x.name;
      assert(!x.isSymbolicLink(),'模块直写目录存在链接');
      if(x.isDirectory()&&r.files.some(f=>f.startsWith(name+'/')))walk(path.join(dir,x.name),name+'/');
      else assert((after||t.artifacts)&&x.isFile()&&expected.has(name),'直写仅允许独占的新交付目录，发现未授权文件');
    }
  }
  walk(r.cwd);
}
// Only verified, resumed revisions can use edits. Keep general rewrites on
// the original full-file protocol and periodically require a full revision.
export function offerEdits(t){
  return !!(t.round>1&&t.conversation&&!t.textOnly&&!t.directWrite&&!t.mcp&&
    t.artifacts?.some(a=>a.bytes>=4096)&&t.feedback&&
    !/重写|全文|整体重|全量|全部重|重构|大改|rewrite|refactor|full (?:file|text)/i.test(t.feedback)&&
    /只改|仅改|局部|修正|更正|替换|错别字|一处|几处|微调|改为|改成|改到|补充|修复|replace|fix\b|typo|only change/i.test(t.feedback)&&
    (t.turns??[]).filter(x=>x.edited?.length).length<2);
}
function applyEdits(source,edits){
  assert(Array.isArray(edits)&&edits.length>0&&edits.length<=8,'局部修订须提供 1 至 8 处替换');
  const spans=edits.map(e=>{
    assert(e&&typeof e.old==='string'&&e.old.trim()&&typeof e.new==='string'&&
      e.old!==e.new&&Object.keys(e).length===2,'局部修订需提供不同的原文和新文');
    const at=source.indexOf(e.old);
    assert(at>=0&&source.indexOf(e.old,at+1)<0,'局部修订原文没有唯一匹配，未写入');
    return {at,end:at+e.old.length,text:e.new};
  }).sort((a,b)=>a.at-b.at);
  // All offsets refer to the same immutable version. No regex or substitution syntax.
  let from=0,result='';
  for(const span of spans){
    assert(span.at>=from,'局部修订原文重叠，未写入');
    result+=source.slice(from,span.at)+span.text;
    from=span.end;
  }
  result+=source.slice(from);
  assert(result!==source,'局部修订未产生变化');
  return result;
}
function parseFiles(r,t,reply){
  const files=r.files;
  const raw=reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1');
  let rows;
  try{rows=JSON.parse(raw).files}catch{}
  assert(Array.isArray(rows)&&rows.length===files.length,'交付文件清单不完整，未写入');
  const values=new Map(),reused=[],edited=[];
  for(const item of rows){
    assert(item&&files.includes(item.path)&&!values.has(item.path),'交付路径越界或重复');
    let text=item.content;
    const patch=Object.hasOwn(item,'edits');
    if(patch||Object.hasOwn(item,'unchanged')){
      if(patch)assert(offerEdits(t)&&Object.keys(item).length===2,'本轮不支持该局部修订，请交回主控核对');
      else assert(t.round>1&&t.artifacts&&item.unchanged===true&&text===undefined,'只能在返工时明确复用上轮交付文件');
      const previous=t.artifacts.find(f=>f.path===item.path);
      assert(previous&&previous.bytes<=512*1024,'缺少可复用的文件回执');
      // Always use this task's last verified output, which may be a staged copy.
      const bytes=fs.readFileSync(path.join(t.outputRoot,item.path));
      assert(previous.bytes===bytes.length&&previous.sha256===hash(bytes),'上轮交付文件已变化，停止复用');
      text=bytes.toString('utf8');
      assert(Buffer.from(text).equals(bytes),'复用文件编码无效');
      if(patch){
        text=applyEdits(text,item.edits);
        edited.push(item.path);
      }else reused.push(item.path);
    }
    assert(typeof text==='string'&&text.trim()&&!text.includes('\0')&&
      text.isWellFormed()&&Buffer.byteLength(text)<=512*1024,'交付文本为空、损坏或过长');
    values.set(item.path,text);
  }
  assert(reused.length<files.length,'返工未返回任何修订文件，请交主控核对');
  return {values,reused,edited};
}
function inventory(root,files){
  assert(fs.realpathSync(root)===root,'交付目录已变化');
  return scope(root,files).map(file=>{
    const target=path.join(root,file);
    const stat=fs.statSync(target,{throwIfNoEntry:false});
    assert(stat?.isFile()&&stat.size>0,'缺少有效交付文件 '+file);
    return {path:file,bytes:stat.size,sha256:digestFile(target)};
  });
}
export function verifyArtifacts(r,t){
  assert(t.artifacts&&JSON.stringify(inventory(t.outputRoot,r.files))===JSON.stringify(t.artifacts),'交付文件与回执不同，请重新核对');
  exclusive(r,t,true);
}
// The desktop supplies only a card revision and an index. Never turn paths
// from a model's free-form reply or the workspace wish list into file links.
export function readArtifact(r,store,index,revision){
  const t=r.tasks.find(x=>x.id==='module'&&x.owner!==r.host&&x.state==='done'&&!x.textOnly);
  assert(!r.archived&&String(r.rev)===revision&&t&&!t.call,'任务已变化，请刷新后再查看');
  const item=/^(?:0|[1-9]\d?)$/.test(index)&&t.artifacts?.[Number(index)],root=t.outputRoot;
  assert(item&&item.path===r.files[Number(index)]&&typeof root==='string'&&
    (root===r.cwd||(store&&path.dirname(root)===store&&path.basename(root).startsWith('delivery-'+r.id+'-'))),
    '找不到本轮交付文件');
  assert(fs.realpathSync(root)===root,'交付目录已变化');
  const [relative]=scope(root,[item.path]),file=path.join(root,relative);
  const info=fs.statSync(file,{throwIfNoEntry:false});
  assert(info?.isFile()&&info.size===item.bytes,'交付文件已移动、删除或修改');
  const data=info.size<=512*1024?fs.readFileSync(file):null;
  assert((data?hash(data):digestFile(file))===item.sha256,'交付文件已修改，无法确认原版本');
  const text=data?.toString('utf8');
  return {file,text:text&&!text.includes('\0')&&Buffer.from(text).equals(data)?text:null};
}
export function deliver(r,t,reply,store){
  validateModule(r);
  let root=r.cwd,reused=[],edited=[];
  if(!t.directWrite){
    if(t.artifacts)verifyArtifacts(r,t);
    const batch=parseFiles(r,t,reply),values=batch.values;
    reused=batch.reused;
    edited=batch.edited;
    // Never overwrite existing work. Keep all files of a revision together.
    if(r.files.some(f=>fs.existsSync(path.join(root,f)))){
      fs.mkdirSync(store,{recursive:true});
      assert(fs.realpathSync(store)===store,'暂存目录不可为链接');
      root=fs.mkdtempSync(path.join(store,'delivery-'+r.id+'-'));
    }
    scope(root,r.files);
    for(const f of r.files)fs.mkdirSync(path.dirname(path.join(root,f)),{recursive:true});
    const written=[];
    try{
      for(const f of scope(root,r.files)){
        fs.writeFileSync(path.join(root,f),values.get(f),{flag:'wx',encoding:'utf8'});
        written.push(f);
      }
    }catch(e){
      // Roll back only newly created files still equal to this response.
      for(const f of written){
        const p=path.join(root,f);
        scope(root,[f]);
        if(fs.readFileSync(p,'utf8')===values.get(f))fs.unlinkSync(p);
      }
      throw e;
    }
  }
  exclusive(r,t,true);
  const artifacts=inventory(root,r.files);
  return {artifacts,outputRoot:root,reused,edited,changes:r.files.filter(f=>!reused.includes(f)),
    result:(t.directWrite?'反重力直写':root===r.cwd?'Trio 保存新文件':'保留原件，另存交付副本')+' · '+r.files.length+' 个文件'+
    (reused.length?'，复用 '+reused.length+' 个':'')+'\n'+root+'\n'+r.files.join('\n')};
}
