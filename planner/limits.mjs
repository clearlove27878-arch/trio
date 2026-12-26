// Seconds inside model bridges, milliseconds only at the process boundary.
export const maxReviewSeconds=900;
export const maxModuleSeconds=2700;
export function watchDelivery(t){
  return t?.id==='module'&&t.owner==='antigravity'&&t.progressLimit===maxModuleSeconds&&
    !t.textOnly&&!t.fixedTimeout&&!t.mcp&&!!(t.round>1||t.share)&&/(?:^|-)neon(?:-|$)/i.test(t.model);
}
const graceSeconds=60;
export const harnessWaitMs=240_000;
export const outerWaitMs=seconds=>(seconds+graceSeconds)*1000;
export const textWaitMs=seconds=>Math.max(harnessWaitMs,outerWaitMs(seconds));
export const reviewTimeoutMessage=/^Exceeded (\d+)s; the child process tree was terminated$/;

function longWork(text){
  return text.length>=600||/长文|全文|长稿|完整.{0,8}(?:稿|口播|讲解|分析|报告)|逐段|逐项核查|深度|复杂|深入|多文件|长篇|详尽|详细|全面审|系统性|[1-9]\d{3,}\s*(?:个?汉?字|词|words?)|long[- ]form|in[- ]depth|comprehensive|full (?:script|draft|report)/i.test(text);
}
export function reviewBudget({reviewTimeoutSeconds:seconds}={}){
  if(seconds!==undefined){
    if(!Number.isSafeInteger(seconds)||seconds<30||seconds>maxReviewSeconds)
      throw Error('reviewTimeoutSeconds 需为 30 到 900 的整数秒');
    return seconds;
  }
  return 600;
}
export const textBudget=spec=>longWork(spec.dsTask||spec.prompt||'')?300:120;
export function retryBudget(task){
  const initial=reviewBudget();
  if(task.fixedTimeout)return task.timeoutSeconds;
  const previous=task.timeoutSeconds??Number(reviewTimeoutMessage.exec(task.result)?.[1]??0);
  const timedOut=task.failureKind==='timeout'||reviewTimeoutMessage.test(task.result);
  return Math.min(maxReviewSeconds,Math.max(initial,previous*(timedOut?2:1)));
}
