import {route,excludesDS,excludesPeer,dsLead,aboutRouting,longModule} from './router.mjs';
import {efforts,loadCatalog} from './catalog.mjs';
import {reviewBudget,textBudget,maxModuleSeconds} from './limits.mjs';

const norm=s=>s.normalize('NFKC').toLowerCase().trim().replace(/[()]/g,' ').replace(/[\s_-]+/g,' ').trim();
const escape=s=>s.replace(/[.*+?^$()|[\]\\]/g,'\\$&');
const tier=/ (low|medium|high|xhigh)$/;
const idTier=/-(low|medium|high|xhigh)$/;
const family=s=>s.replace(/^(?:gemini|claude|gpt) (?:\d+(?:\.\d+)* )?/,'').replace(/(?: \d+(?:\.\d+)*)+$/,'');
const version=row=>(row.name.match(/\d+(?:\.\d+)*/g)??row.id.match(/\d+/g)??[]).flatMap(n=>n.split('.').map(Number));
function newest(a,b){
  const x=version(a),y=version(b);
  for(let i=0;i<Math.max(x.length,y.length);i++)if((x[i]??0)!==(y[i]??0))return (y[i]??0)-(x[i]??0);
  return 0;
}
function names(row){
  const slug=norm(row.id).replace(tier,''),display=norm(row.name).replace(tier,'');
  const aliases=[slug,display,display.replace(/^(?:gemini|claude|gpt) /,''),family(slug),family(display)];
  if(/orchestrator/.test(slug))return [slug,display];
  return [...new Set([...aliases,...aliases.slice(3).map(n=>slug.split(' ')[0]+' '+n)])].filter(n=>n&&/[a-z]/.test(n));
}
function aliases(rows){
  const keys=[...new Set(rows.flatMap(names))].sort((x,y)=>y.length-x.length);
  return keys.map(s=>escape(s).replaceAll(' ','[ _-]+')).join('|');
}
const reject=/(?:不要|不准|禁用|不用|别用|不要用|禁止|不要调用|不调用|不用调用|避免|exclude|without|do not use|don't use)\s*(?:再|使用|调用|选择|给|派给|用)?\s*(?:最新的?)?\s*$/i;
const command=/(?:调用|使用|选用|选择|指派|换成|切换[至到]|改用|交给|派给|指定|模型|请|让|用|我要|use|call|assign|model|@)\s*[:=：]?\s*(?:最新的?)?\s*$/i;
const job=/^\s*(?:[：:,，、+&]|一起|同时|并行|分别|负责|帮我|来|做|写|算|起草|检查|分析|复核|校对|在|和|与|给|核算|计算|实现|处理|审阅|评审|审查|review|check|$)/i;
function detect(raw,rows){
  const text=raw.normalize('NFKC').replace(/(?:测试用例|示例文本|测试输入|字面量|test input)\s*[:：]?\s*(?:“[^”]*”|"[^"]*"|「[^」]*」)/gi,'')
    .replace(/\((low|medium|high|xhigh)\)/gi,' $1').replace(/Orchestrator\s*\(([^()]+)\)/gi,'Orchestrator $1');
  const list=aliases(rows);
  const denied=[],chosen=[];
  if(!list)return {denied};
  const pattern=new RegExp('(?<![a-z0-9_.-])('+list+')(?:[ _-]+(low|medium|high|xhigh))?(?![a-z0-9_-])','ig');
  for(const m of text.matchAll(pattern)){
    // In “调用 DS 和 Neon”, the verb (including any negation) governs both names.
    const pre=text.slice(0,m.index).replace(dsLead,''),post=text.slice(m.index+m[0].length);
    const label=norm(m[1]);
    if(reject.test(pre)||/^\s*(?:不要用|禁用|不用)/.test(post)){denied.push(label);continue}
    const direct=command.test(pre);
    if(!direct&&(!job.test(post)||(!/^\s*(?:负责|复核|核算|检查|审阅|审查|评审|来|帮我|给|[：:])/.test(post)&&
      !/^(?:\s*[$/]?trio)?\s*$/i.test(pre)&&!/(?:同时|并行|派发|[，,。；;：:\n])\s*$/.test(pre))))continue;
    if(/^\s*(?:是什么|是什么意思|有哪些|有何|的区别|[?？]|怎么样|和.*(?:区别|对比|哪个好))/.test(post))continue;
    chosen.push({label,effort:m[2]?.toLowerCase(),typed:m[0]});
  }
  const unique=[...new Set(chosen.map(x=>x.label))];
  if(unique.length>1)throw Error('一次对端评审只能指定一个模型，请确定本次使用 '+unique.join(' 或 '));
  return {...chosen[0],denied};
}
function resolve(rows,requested,level,denied){
  if(typeof requested!=='string'||!requested.trim()||requested.length>110)throw Error('模型名称无效');
  const name=norm(requested),base=name.replace(tier,''),explicit=name.match(tier)?.[1];
  if(explicit&&level&&explicit!==level)throw Error('模型编号和指定思考强度不一致');
  const effort=explicit||level||'high';
  if(!efforts.includes(effort))throw Error('桥接不支持该思考强度：'+effort);
  let matches=rows.filter(row=>names(row).includes(base));
  if(!matches.length)throw Error('找不到指定模型 '+requested+'，请用 models refresh 更新清单');
  const exact=matches.find(row=>row.id===requested.toLowerCase());
  if(exact)matches=[exact];
  matches.sort(newest);
  const target=matches[0].id.replace(idTier,'');
  matches=matches.filter(row=>row.id.replace(idTier,'')===target);
  const chosen=matches.find(row=>{
    const suffix=row.id.match(idTier)?.[1];
    if(suffix)return suffix===effort;
    return !row.efforts?.length||row.efforts.includes(effort);
  });
  if(!chosen)throw Error(target+' 没有可用的 '+effort+' 档，未自动降档');
  if(denied.some(d=>names(chosen).includes(d)))throw Error('已排除 '+chosen.id+'，请指定其他模型');
  return {model:chosen.id,effort};
}
export function plan(spec,catalog,read=loadCatalog){
  const {host='codex',reviewModel,reviewEffort,prompt='',textReview=false,dsTask=''}=spec;
  const timeoutSeconds=reviewBudget(spec);
  if(!spec.reviewTask&&!dsTask&&!textReview&&!spec.directWrite&&aboutRouting(prompt))
    return route({host,prompt:'',ds:false});
  if(textReview&&(host!=='antigravity'||spec.ds===false||excludesDS(prompt)||excludesDS(dsTask)))
    throw Error('文本通道仅供反重力主控且需授权');
  const peer=host==='codex'?'antigravity':'codex';
  const online=!catalog&&peer==='antigravity'&&process.env.TRIO_MODELS_OFFLINE!=='1'&&process.env.TRIO_TEST_UI!=='1';
  catalog??=read({agent:peer,offline:true});
  const rows=catalog[peer],picked=detect(prompt,rows);
  const named=reviewModel??picked.label;
  const fullId=prompt.match(/(?:调用|选用|切换[到至]|改用|指定|使用|用|模型[:：=]|\buse|\bcall)\s*((?:gemini|claude|gpt)-[a-z0-9_.-]+)/i)?.[1]??
    prompt.match(/(?:指定模型|调用模型|模型[：:=])\s*([a-z][a-z0-9_.-]*)/i)?.[1];
  const role=host==='codex'?'Gemini|反重力|Antigravity':'Codex';
  const namedRole=new RegExp('(?:调用|使用|交给|让|指定|请|用)\\s*(?:'+role+')(?![a-z0-9_-])','i').test(prompt)&&
    !excludesPeer(prompt,host);
  const result=route({...spec,explicitPeer:named!=null||namedRole,peerNames:picked.typed?escape(picked.typed):''});
  const review=result.tasks.find(t=>t.id==='review'||t.id==='module');
  if(spec.directWrite!==undefined&&typeof spec.directWrite!=='boolean')throw Error('directWrite 需为布尔值');
  if(spec.directWrite){
    if(review?.share)throw Error('比例分工通过 Trio 保存文本，不支持同时启用原生直写');
    if(review?.id!=='module')throw Error('直接写入需要明确的反重力模块和文件清单');
    review.directWrite=true;
  }
  // Re-resolve on the new list so an explicit family can pick up a new version.
  const coldName=!rows.length&&/(?:调用|选用|切换到|改用|指定|用|我要|^)\s*(?:(?:deepseek|dsh?)\s*(?:和|与|及|还有|、|\+|and|&)\s*)?(?:最新的?)?(?:hydrogen|neon|helium|carbon|claude|sonnet|opus)(?![a-z])/i.test(prompt);
  if(online&&(review||fullId||coldName)&&!excludesPeer(prompt,host)&&(!rows.length||catalog.warning)){
    const fresh=read({agent:peer,offline:false});
    // A model removed during refresh must not silently become the default.
    return plan({...spec,reviewModel:reviewModel??picked.typed},fresh,read);
  }
  if(fullId&&!picked.label&&!picked.denied.length&&!reviewModel)throw Error('找不到指定模型 '+fullId+'，请用 models refresh 更新清单');
  if(review){
    const standard=host==='antigravity'?'astra':result.simple?'helium':'neon';
    const selection=resolve(rows,named??standard,reviewEffort??picked.effort,picked.denied);
    if(picked.label&&reviewModel!=null&&!names(rows.find(row=>row.id===selection.model)).includes(picked.label))
      throw Error('提示词与模型参数不一致，请保留用户点名的模型');
    Object.assign(review,selection,{timeoutSeconds});
    if(longModule(spec,review))review.progressLimit=maxModuleSeconds;
    if(spec.reviewTimeoutSeconds!==undefined)review.fixedTimeout=true;
    if(catalog.warning&&host==='codex')result.warning=[result.warning,catalog.warning].filter(Boolean).join('，');
  }
  if(textReview){
    const {tasks,estimate,parallelText}=result;
    const needs=tasks.slice(0,-1).filter(t=>!parallelText||t.id!=='review').map(t=>t.id);
    tasks.splice(-1,0,{id:'text',owner:'deepseek',title:'DS 文本复核',needs,brief:dsTask,timeoutSeconds:textBudget(spec)});
    estimate.inputMin+=Math.ceil((dsTask||prompt).length/4)+1;estimate.inputMax+=(dsTask||prompt).length*2+2000;
    estimate.outputMin+=128;estimate.outputMax+=6000;
    tasks.at(-1).needs.push('text');
  }
  for(const task of result.tasks)if(task.owner==='deepseek')Object.assign(task,catalog.deepseek);
  return result;
}
