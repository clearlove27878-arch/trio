import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';

// Exercise the public CLI with no permission to write, launch agy, or spawn workers.
const home=path.resolve(import.meta.dirname,'..');
function offline(args,spec){
  const p=spawnSync(process.execPath,['--permission','--allow-fs-read='+home,'--no-warnings','trio.mjs',...args],{
    cwd:home,input:JSON.stringify(spec),encoding:'utf8',windowsHide:true,timeout:10000,
    env:{...process.env,TRIO_MODELS_OFFLINE:'1',TRIO_TEST_UI:'1'}});
  assert.equal(p.status,0,p.stderr);
  return JSON.parse(p.stdout);
}
test('离线预演在禁止写入与启动子进程时仍能完成',()=>{
  const off=offline(['preview'],{prompt:'只用 DS 复核架构'});
  assert.deepEqual(off.tasks.map(t=>t.owner),['codex']);
  const p=offline(['preview'],{host:'antigravity',prompt:'只用 DS 复核架构'});
  assert.deepEqual(p.tasks.map(t=>t.owner),['deepseek','antigravity']);
  assert.equal(p.tasks[0].planOnly,true);
  assert.ok(p.estimate.inputMin>0);
  assert.deepEqual(offline(['preview'],{prompt:'什么是闭包？'}).tasks.map(t=>t.id),['accept']);
});
test('只读模型命令可在未授权访问项目外目录时运行',()=>{
  const c=offline(['models','offline']);
  assert.ok(Array.isArray(c.antigravity));assert.ok(Array.isArray(c.codex));
  assert.deepEqual(c.deepseek,{model:'deepseek-flash',effort:'high'});
});
