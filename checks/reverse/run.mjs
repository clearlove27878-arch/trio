// Run only in the original Antigravity terminal. Never synthesize host metadata.
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {maxReviewSeconds,outerWaitMs} from '../../planner/limits.mjs';
const cli=resolve(import.meta.dirname,'../../trio.mjs');
const command=(args,record)=>{
  const r=spawnSync(process.execPath,['--no-warnings',cli,...args],{encoding:'utf8',input:record?JSON.stringify(record):undefined,windowsHide:true,timeout:outerWaitMs(maxReviewSeconds)+15000});
  if(r.error)throw Error(r.error.code);
  if(!r.stdout?.trim())throw Error('CLI could not run, status '+r.status);
  const body=JSON.parse(r.stdout);
  if(body.error)throw Error(body.error);
  return body;
};
try{
  const [action='begin',id]=process.argv.slice(2);
  if(action==='begin'||action==='resume'){
    const item=action==='resume'?command(['show',id]):command(['create'],{title:'实测 · 反重力主控只读复核',workspace:import.meta.dirname,host:'antigravity',ds:false,
      prompt:'请复核纯算式。100 次中命中 82 次，命中率为 82.0%，只回复百分比。禁止改动文件、运行工具或额外委派。'});
    if(item.workspace!==import.meta.dirname||item.host!=='antigravity'||!item.blocked)throw Error('not a reverse test');
    if(item.phase==='待核对原调用')command(['recover',id]);
    if(command(['show',item.id]).phase==='任务失败')command(['retry',item.id]);
    const r=command(['run',item.id]);
    console.log('TRIO_REQUEST '+JSON.stringify({id:r.id,dispatch:r.dispatch}));
    process.exit(0);
  }
  if(action!=='finish'||!id)throw Error('expected finish and a task ID');
  const receipt=JSON.parse((await import('node:fs')).readFileSync(0,'utf8').replace(/^\uFEFF/,''));
  const r=command(['receive-review',id],receipt);
  const task=r.tasks[0];
  const ok=task.id==='review'&&task.owner==='codex'&&task.state==='done'&&/82(?:[.]0)?\s*%/.test(task.result);
  if(ok)command(['done',id,'accept','反重力主控收到 Codex 回执，百分比与本地断言一致。']);
  console.log('TRIO_REVERSE '+JSON.stringify({id:r.id,owner:task.owner,state:task.state,ok}));
  if(!ok)process.exitCode=1;
}catch(err){console.log('TRIO_ERROR '+err.message.slice(0,145));process.exitCode=1;}
