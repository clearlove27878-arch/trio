const HOSTS = new Set(['codex', 'antigravity']);
export const binaryTarget=f=>/\.(?:docx?|xlsx?|pptx?|pdf|zip|gz|png|jpe?g|gif|webp|mp[34]|wav|bin|db|sqlite|dta)$/i.test(f);
const DIFFICULTIES = new Set(['easy', 'hard', 'auto']);
const DS = '(?<![a-z0-9])(?:deepseek|dsh?)(?![a-z0-9])';
const DISABLE_DS = new RegExp(
  `(?:(?:不要|不用|别|禁止|禁用|停用|不使用|无需|不需要|避免|拒绝)(?:再)?(?:用|使用|调用|交给|让)?\\s*${DS}` +
  `|(?<![a-z0-9])(?:do\\s+not|don't|never|no|without|avoid|disable)\\s+(?:use\\s+|using\\s+|call\\s+)?${DS}` +
  `|${DS}\\s*(?:off|disabled|禁用|停用|不用))`
);
const call='(?:(?:用|使用|调用|交给|让|请|由|派给|切换到|走|指定|派发)\\s*|(?<![a-z0-9])(?:use|using|call|ask|have|let|delegate\\s+to|hand\\s+(?:it\\s+)?to|switch\\s+to|route\\s+to|with|via)\\s+)';
const REQUEST_DS=new RegExp(call+DS);
const togetherWith='\\s*(?:和|与|及|还有|、|\\+|and|&)\\s*';
export const dsLead=new RegExp(DS+togetherWith+'$','i');
// Model configuration, examples and questions about delegation are local.
export function aboutRouting(raw){
  const s=instruction(raw).trim();
  const unquoted=s.replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/g,' ');
  const invoke=/调用|使用|派发|交给|派给|请用|让/;
  if(invoke.test(s)&&!invoke.test(unquoted))return true;
  return !/(?:现在执行|实际派发|立即执行)/.test(unquoted)&&(
    /^(?:请|我想知道|我想了解)?(?:能不能|能否|是否可以|如何|怎么|可不可以|可以吗|怎样)\s*(?:同时|并行|直接|默认|通过\s*trio\s*)?(?:使用|用|调用|让|派发)/.test(s)||
    /^(?:把|将)?\s*trio\s*(?:设置|设为|设成|配置|改成|改为)|(?:设为|设置为|改为|设成|改成)\s*(?:默认)?\s*(?:用|通过|走)?\s*trio|^(?:比如说?|例如|示例|举例|假如|如果)[, :]*(?:我想|我要|请)?(?:用|调用|使用)/.test(s)||
    /^(?:我要|请)?(?:调用|使用|用).{0,40}(?:有什么区别|怎么设置|怎么配置|可以吗|行吗|会收费吗)[?。!]*$/.test(s));
}
const REVIEW = /审阅|审查|评审|复核|走查|代码审查|检查代码|(?<![a-z0-9])(?:review|code\s+review|audit|inspect\s+(?:the\s+)?code)(?![a-z0-9])/;
const PROSE = /润色|改写|起草|撰写|扩写|续写|精简|重写|写作|(?:写|修改|完善|生成|整理).{0,8}(?:论文|文稿|报告|正文|章节|摘要|引言|综述|讲稿|文章|段落|文案|邮件|提纲)|\b(?:draft|rewrite|proofread|polish)\b/;
const DOCUMENT = /脚本|代码|程序|排版|导出|生成文件|制作|文档|表格|公式|图表|\b(?:word|excel|pptx?|docx|xlsx|pdf|code|script)\b/;
const CODE_ACTION = /实现|编写|修改|修复|重构|生成|创建|新增|添加|删除|移除|更新|改造|迁移|补全|接入|集成|优化|批量|全量|重命名|小改|微调|写(?:代码|脚本|函数|测试|组件|接口|模块|程序|文件|逻辑|页面|服务|一个|个)|(?<![a-z0-9])(?:implement|write|code|edit|modify|fix|refactor|generate|create|add|remove|delete|update|rename|migrate|patch|scaffold|build|develop|integrate|optimize|convert|port)(?![a-z0-9])/;
const COMPLEX = /复杂|架构|重构|迁移|并发|分布式|跨文件|全链路|端到端|大规模|性能|安全|多模块|多文件|(?<![a-z0-9])(?:complex|architecture|refactor|migration|migrate|multi-?file|cross-?file|concurrency|distributed|end-to-end|large-?scale|performance|security|overhaul|redesign)(?![a-z0-9])/;
const BULK = /批量|全量|所有文件|全部文件|逐个|每个文件|多个文件|一揽子|(?<![a-z0-9])(?:batch|bulk|all\s+files|every\s+file|each\s+file|multiple\s+files|across\s+files)(?![a-z0-9])/;
const SMALL = /小改|微调|小调整|小修改|轻微修改|只改|仅改|只修改|仅修改|改一行|简单修改|小修补|拼写|(?<![a-z0-9])(?:(?:small|tiny|minor|trivial|quick)\s+(?:change|edit|fix|update|patch|tweak)|one[- ]line|typo)(?![a-z0-9])/;

function instruction(raw){
  // Only omit examples explicitly introduced as literal test data. A quoted user
  // restriction by itself must still be honored.
  return String(raw).normalize('NFKC').toLowerCase().replace(/(测试用例|示例文本|测试输入|字面量|test input)\s*[:：]?\s*(?:“[^”]*”|"[^"]*"|「[^」]*」)/gi,'$1');
}
// Extending a deadline requires both scale and difficulty. A named model,
// a long review, or a large file list by itself is not an opt-in.
export function longModule({prompt,files=[],difficulty='auto',reviewTimeoutSeconds},task){
  if(task.id!=='module'||task.owner!=='antigravity'||task.textOnly||!files.length||
    !/(?:^|-)neon(?:-|$)/i.test(task.model)||difficulty==='easy'||reviewTimeoutSeconds!==undefined)return false;
  const text=instruction(prompt);
  if(SMALL.test(text)||/简单|轻量|短任务|(?:不(?:要|用)?|别|禁止|无需)(?:自动)?(?:延[时长]|续时|加时)|\b(?:simple|trivial|quick)\b/.test(text))return false;
  const hard=difficulty==='hard'||COMPLEX.test(text.replace(/多文件|大规模|跨文件|全链路|端到端|multi-?file|large-?scale/g,''))||
    /长难|高难|困难|很难|难任务|难度高|\b(?:hard|difficult)\b/.test(text);
  const large=files.length>=3||text.length>=600||
    /长难|长任务|长时间|耗时|大模块|大型|大规模|跨文件|多文件|全链路|端到端|(?:[2-9]\d|1[6-9])\s*分钟|\b(?:large|long[- ]running|multi[- ]file)\b/.test(text);
  return hard&&large;
}
const localOnly=/(?:只|仅)(?:在|用|限)?本地|仅限主控|不得外发|禁止外发|不要外发|不外发|local only|no external calls/;
const ban='(?:不要|不用|禁用|停用|关闭|排除|关掉|禁止|别|不需要|无需|不准|不|do not use|without|disable)(?:再)?(?:使用|用|调用|交给|让|派给)?\\s*';
const join='\\s*(?:和|与|及|或|、|and|or|&)\\s*';
const peerThenDS=new RegExp(ban+'(?:gemini|反重力|antigravity|codex)'+join+DS);
export function excludesPeer(raw,host='codex'){
  const s=instruction(raw).replace(/([识区鉴判甄辨类级])别/g,'$1_');
  const peer=host==='codex'?'(?:gemini|反重力|antigravity)':'codex';
  return localOnly.test(s)||new RegExp(ban+'(?:'+DS+join+')?'+peer+'(?![a-z0-9_-])|'+peer+'\\s*(?:不要用|不用|禁用|停用|关闭)').test(s);
}
export function excludesDS(raw) {
  // “识别策略，使用 DS”中的“别”属于名词，不能当成“别用 DS”的禁令。
  const s=instruction(raw).replace(/([识区鉴判甄辨类级])别/g,'$1_');
  return localOnly.test(s)||peerThenDS.test(s)||DISABLE_DS.test(s) ||
    /(?:不|勿|关掉|停止|关闭|排除|不要|禁止|停掉|别)[^,。;:!?\n]{0,6}(?:deepseek|\bds\b)|(?:deepseek|\bds\b)[^,。;:!?\n]{0,4}(?:关闭|停止|禁用|不要用)/i.test(s);
}
// A share is a role preference, never a meter or a grant. Require a direct
// assignment so percentages in source material don't turn into dispatches.
function executionShare(text,host){
  const peer=host==='codex'?'(?:反重力|gemini|antigravity)':'codex';
  const amount='(100\\s*%|[1-9]?\\d\\s*%|[一二三四五六七八九十]成|百分之九十|百分之百)';
  const work='(?:的?\\s*(?:工作量|工作|任务量|任务|活儿?|执行工作))?';
  const target='(?:交给|分配给|分给|派给|给|交由|由|让)';
  const name='(?:'+peer+'|对端)(?![a-z_-])';
  const before=new RegExp('(?<![a-z0-9.])'+amount+'\\s*'+work+'\\s*'+target+'\\s*'+name,'g');
  const after=new RegExp('(?<![a-z0-9_-])'+name+'\\s*(?:来|去)?(?:负责|承担|执行|完成|处理|做|干|占|分担|分配)?\\s*[:]?\\s*'+amount,'g');
  const source=text.replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/g,' ');
  const shares=new Set();
  for(const match of [...source.matchAll(before),...source.matchAll(after)]){
    const prefix=source.slice(0,match.index).split(/[,。;:!?\n]/).at(-1);
    if(/(?:不要|不让|不把|不交给|别|不准|不可|禁止|取消|无需|不用|避免|示例|例如|比如|假设|能否|是否|如果|不能|不超过|最多|降低到|改为不)\s*.{0,12}$/.test(prefix))continue;
    if(/(?:命中率|准确率|占比|概率|增长|增长率|置信度|进度|效率|已完成|预算|额度|得分|达到|完成了|节省|节约|省下|下降|提高)\s*(?:为|是|到|达)?\s*$/.test(prefix))continue;
    const suffix=source.slice(match.index+match[0].length);
    if(/^\s*(?:的)?(?:准确率|命中率|概率|置信度|预算|额度|数据|样本|股份|股权|折扣|置信区间|以上的样本)/.test(suffix))continue;
    const n=match[1];
    shares.add(n.includes('%')?parseInt(n,10):n.endsWith('成')?'零一二三四五六七八九十'.indexOf(n[0])*10:n==='百分之九十'?90:100);
  }
  if(shares.size>1)throw Error('对端工作量指定不一致，请保留一个比例');
  return [...shares][0];
}
export function route({ prompt, host = 'codex', files = [], difficulty = 'auto', ds = true, reviewTask='', dsTask='', textReview=false, explicitPeer=false, peerNames='' }) {
  if (!HOSTS.has(host)) throw new RangeError(`invalid host: ${host}`);
  if (!DIFFICULTIES.has(difficulty)) throw new RangeError(`invalid difficulty: ${difficulty}`);

  const raw = typeof prompt === 'string' ? prompt : String(prompt ?? '');
  const text = instruction(raw);
  const fileCount = Array.isArray(files) ? files.length : 0;
  const allowDS = ds !== false && !excludesDS(text) && !excludesDS(dsTask);
  const peer = host==='codex' ? /gemini|反重力|antigravity/i : /codex/i;
  const sequential = /先.{0,35}(?:再|然后|之后|完成后)|串行|依次|顺序执行|(?:不要|禁止|不许|不能|不可|勿|别|无需|不)(?:同时|并发|并行)|sequential|one at a time|do not (?:parallelize|run in parallel)/i.test(text);
  const together = !sequential && /并行|并发|同时|一起|独立分工|各自|in parallel|concurrent|simultaneous/i.test(text);
  const informational=/(能不能|是否支持|可不可以|能否|如何|怎么|can (?:i|you)|how (?:do|to))/.test(text)&&!/(请.{0,8}(?:同时|并行)|实际派发|现在执行)/.test(text);
  const peerName='(?:'+peer.source+(peerNames?'|'+peerNames:'')+')(?![a-z0-9_-])';
  const pair='(?:'+DS+togetherWith+peerName+'|'+peerName+togetherWith+DS+')';
  const joint=new RegExp(call+pair+'|^(?:[$/]?trio\\s*)?'+pair+'\\s*(?:一起|分别|帮我|复核|分析|计算|核算|检查|校对|写|做|实现|处理)','i');
  const paired=joint.test(text)&&!excludesDS(text);
  const namedPair = !informational && (paired ||
    together && (explicitPeer||peer.test(text)) && new RegExp(DS).test(text));
  // Keep the shared prompt intact for ordinary free-form requests. The labels
  // below are only summaries for the board, never a substitute for context.
  const assignment=names=>{
    const m=raw.match(new RegExp('(?:^|[\\s，,、；;。])(?:\\d+[.、)]\\s*)?(?:'+names+')\\s*(?:[:：]|负责|负责做|来做)\\s*([^\\n；;。]+)','i'));
    return m?.[1]?.split(/[，,]\s*(?:gemini|反重力|antigravity|codex|ds|deepseek)\s*(?:[:：]|负责)/i)[0].trim().slice(0,120);
  };
  const peerBrief=assignment(peer.source+(peerNames?'|'+peerNames:'')),dsBrief=assignment('deepseek|ds');
  const assigned=!!(peerBrief&&dsBrief&&!informational);
  const requested = !!(reviewTask && dsTask) || namedPair || assigned;

  const wantsReview = explicitPeer || REVIEW.test(text) || !!reviewTask || requested;
  const readOnlyRule = /仅审|只读(?!指令|用例|权限|测试)|只审|不(?:要)?(?:写入|改动|修改)|read[- ]only|do not (?:write|edit|modify)/;
  const readOnly = readOnlyRule.test(text);
  const draft = !readOnly && PROSE.test(text) && !/(?:改写|重写|精简).{0,6}(?:程序|脚本|代码|函数|模块|接口)/.test(text);
  const build = !readOnly && fileCount > 0 && (draft ? DOCUMENT.test(text) : CODE_ACTION.test(text));
  const small = SMALL.test(text);
  const autoComplex = !small && (COMPLEX.test(text) || (build && (BULK.test(text) || fileCount >= 3)));
  const hard = difficulty === 'hard' || (difficulty === 'auto' && autoComplex);
  const simple = difficulty==='easy'||(difficulty==='auto'&&!hard&&!COMPLEX.test(text)&&fileCount<3&&
    (small||/简单|轻量|基础算术|只算|只核对|核对数字|错别字|标点|一句话|只答|quick check|simple task|spelling/.test(text)));
  // A request restricted to DS must not start a second review merely because it is complex.
  const onlyDS = !paired&&new RegExp('(?:(?:只|仅|仅仅)(?:需要|需)?(?:用|调用|交给|派给|让|使用)?\\s*'+DS+'|(?:use\\s+)?'+DS+'\\s+only\\b)').test(text)&&!/(?:不要|别|不能|不应|不)(?:只|仅)/.test(text);
  const share=informational?undefined:executionShare(text,host);
  const excludePeer = share===0||excludesPeer(text,host);
  if((onlyDS||excludePeer)&&(explicitPeer||reviewTask))throw Error('对端指派与限制冲突，请核对模型和任务');
  const directDS=!informational&&REQUEST_DS.test(text)&&!excludesDS(text);
  const dsAlone=directDS&&!requested&&!explicitPeer&&!reviewTask&&!peer.test(text)&&!build;
  const review = !onlyDS && !dsAlone && !excludePeer && (wantsReview || hard);
  const complex = hard;
  const preferDS = REQUEST_DS.test(text) || !!dsTask || requested || onlyDS;
  const useDS = build && allowDS && (preferDS || complex);
  const soloPlan = !build && !textReview && allowDS && (requested || directDS || (!informational&&(onlyDS||(excludePeer&&preferDS))));
  const independent = review && !sequential && (together || requested);

  // Only delegate file production with a concrete manifest. Explicit review,
  // local-only, mixed-agent and informational requests keep their old routes.
  const whole = /多轮|两轮|分轮|整个模块|独立完成|完整.{0,8}模块|直接交付|multi[- ]?turn|whole module/i.test(text);
  const deliver = build || draft || /交付|生成|写入|输出文件|创建|实现|(?:完成|制作|编写|开发|写出|做一个).{0,16}(?:模块|文件|程序|脚本|组件|页面)|deliver|create|implement/i.test(text);
  const hostOnly = /只给建议|不要生成|禁止生成|不生成文件|不要改|只返回|只回复|仅返回|只做评审|仅做评审|不要写|禁止写|由主控|由我写|不要多轮|单轮|单次请求|禁止修改|不允许写入|不写文件|不落盘|别写|不许写|不要落盘|do not (?:edit|create|modify)|single[- ]turn/.test(text);
  const mixed = !!dsTask || requested || onlyDS || (preferDS && (!whole || !excludesDS(text)));
  if(share&&!excludePeer&&!onlyDS&&!textReview&&!dsTask&&!(allowDS&&preferDS)){
    const owner=host==='codex'?'antigravity':'codex';
    const hostName=host==='codex'?'codex':'反重力|gemini|antigravity';
    const scopeText=text.replace(new RegExp('(?:'+hostName+'|主控|主模型)\\s*(?:只|仅)(?:做|负责)?(?:规划|方案|审核|审查|审批|审阅|终审|验收)','g'),'');
    const noWrite=!!reviewTask||readOnlyRule.test(scopeText)||/只给建议|只返回|只回复|仅返回|仅回复|只做评审|(?:只|仅)(?:做|给|出|负责)?(?:规划|方案)|不写文件|不落盘|禁止修改|禁止写入|不要改|不要写|不生成文件|不许写|不允许写入|别写|do not (?:edit|create|modify)/.test(scopeText);
    const packageLocally=!noWrite&&files.some(binaryTarget);
    const textOnly=noWrite||!fileCount||packageLocally;
    const tasks=[{id:'module',owner,title:'协作目标 · '+share+'%',needs:[],round:1,share,textOnly,
      ...(reviewTask?{brief:reviewTask}:{})}];
    if(packageLocally)tasks.push({id:'package',owner:host,title:'本地生成并检查成品',needs:['module']});
    tasks.push({id:'accept',owner:host,title:'整合与最终审核',needs:tasks.map(x=>x.id)});
    return {tasks,simple,estimate:{inputMin:0,inputMax:0,outputMin:0,outputMax:0},
      ...(packageLocally?{warning:'对端交付完整内容，二进制文件由主控本地生成并检查'}:{})};
  }
  const moduleWork = host==='codex' && fileCount>0 && !files.some(binaryTarget) && !readOnly &&
    !informational && !excludePeer && !mixed && !reviewTask && !textReview && deliver && !hostOnly &&
    (whole || ((explicitPeer || (hard && !useDS)) && !REVIEW.test(text)));
  if(moduleWork){
    return {tasks:[
      {id:'module',owner:'antigravity',title:'模块规划 · 第 1 轮',needs:[],round:1},
      {id:'accept',owner:host,title:'验收与交付',needs:['module']},
    ],simple,estimate:{inputMin:0,inputMax:0,outputMin:0,outputMax:0}};
  }
  const tasks = [];
  if (review) {
    tasks.push({
      id: 'review',
      title: '对端只读评审',
      owner: host === 'codex' ? 'antigravity' : 'codex',
      needs: [],
    });
  }
  if (draft) {
    tasks.push({id:'draft', title:'起草与修订', owner:host, needs:tasks.map(t=>t.id)});
  }
  if (build || soloPlan) {
    tasks.push({
      id: 'build',
      title: soloPlan ? '只读分析' : draft ? '生成文件与初测' : '实现与修改',
      owner: useDS || soloPlan ? 'deepseek' : host,
      needs: soloPlan ? tasks.filter(t=>t.id==='review').map(t=>t.id) : tasks.map(t=>t.id),
      ...(soloPlan?{planOnly:true}:{}),
    });
  }
  const dsStep=tasks.find(t=>t.id==='build'&&t.owner==='deepseek');
  if(independent && dsStep && (soloPlan || !draft)){
    dsStep.needs=dsStep.needs.filter(id=>id!=='review');
    if(!soloPlan)dsStep.writeNeeds=['review'];
  }
  if(draft&&soloPlan){
    const draftStep=tasks.splice(tasks.findIndex(t=>t.id==='draft'),1)[0];
    draftStep.needs.push('build');tasks.push(draftStep);
  }
  if(reviewTask && review)tasks.find(t=>t.id==='review').brief=reviewTask;
  if(dsStep && dsTask)dsStep.brief=dsTask;
  if(assigned){
    if(review&&!reviewTask)tasks.find(t=>t.id==='review').summary=peerBrief;
    if(dsStep&&!dsTask)dsStep.summary=dsBrief;
  }
  tasks.push({
    id: 'accept',
    title: '验收与交付',
    owner: host,
    needs: tasks.map((task) => task.id),
  });

  if(soloPlan){
    const n=(dsTask||raw).length;
    return {tasks,simple,estimate:{inputMin:3000+Math.ceil(n/4),inputMax:16000+n*2,outputMin:40,outputMax:1500}};
  }
  if (!useDS) {
    return { tasks, simple, estimate: { inputMin: 0, inputMax: 0, outputMin: 0, outputMax: 0 }, ...(independent && textReview?{parallelText:true}:{}) };
  }

  const cjk = (raw.match(/[\u3400-\u9fff]/g) ?? []).length;
  const other = [...raw.replace(/\s+/g, '')].length - cjk;
  const promptTokens = Math.ceil(cjk + other / 4);
  const factor = difficulty === 'hard' || complex ? 1.5 : difficulty === 'easy' ? 0.75 : 1;
  // Cumulative input includes repeated context and cache hits across plan, edits and tests.
  // A heuristic range, not a spend cap. Recalibrate as more local runs become available.
  const inputMin = Math.ceil((12000+promptTokens+fileCount*1200)*factor);
  const inputMax = Math.ceil((125000+promptTokens*12+fileCount*48000)*factor);
  const outputMin = Math.ceil((900+fileCount*250)*factor);
  const outputMax = Math.ceil((20000+fileCount*5000)*factor);

  return {
    tasks,simple,
    estimate: { inputMin, inputMax, outputMin, outputMax },
  };
}
