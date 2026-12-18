import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {setup} from '../setup.mjs';

test('双端安装只预览，显式写入后可重复执行，保留自定义配置',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'trio-setup-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=path.join(home,'Trio 安装');
  fs.mkdirSync(path.join(root,'skills'),{recursive:true});
  fs.copyFileSync(path.join(import.meta.dirname,'../skills/SKILL.template.md'),path.join(root,'skills/SKILL.template.md'));
  const run=(...args)=>setup(['both','--sidecar',...args],{home,root});
  const entries=run();
  assert.equal(entries.length,3);
  assert.ok(entries.every(x=>x.status==='new'&&!fs.existsSync(x.file)));
  assert.throws(()=>run('--apply'),/构建/);
  for(const f of ['Trio.exe','README.md','trio.mjs'])fs.writeFileSync(path.join(root,f),'');
  assert.ok(run('--apply').every(x=>x.status==='created'));
  assert.ok(run('--apply').every(x=>x.status==='current'));
  for(const [i,host] of ['codex','antigravity'].entries()){
    const skill=fs.readFileSync(entries[i].file,'utf8');
    assert.ok(skill.includes('host="'+host+'"')&&skill.includes(path.join(root,'trio.mjs'))&&!skill.includes('{{'));
  }
  assert.equal(JSON.parse(fs.readFileSync(entries[2].file)).command,path.join(root,'Trio.exe'));
  fs.unlinkSync(entries[0].file);
  fs.writeFileSync(entries[1].file,'custom');
  assert.throws(()=>run('--apply'),/未写入/);
  assert.equal(fs.readFileSync(entries[1].file,'utf8'),'custom');
  assert.ok(!fs.existsSync(entries[0].file));
});
