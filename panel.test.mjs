import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {Core} from './core.mjs';
import {catalog} from './checks/catalog.mjs';

// Real WPF controls and a separate local database. No model or desktop access.
const home=import.meta.dirname;
const file=path.join(home,'.local','isolated-ui-test.db');
const code=String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
if($env:TRIO_TEST_UI -ne '1'){throw 'Missing isolation flag'}
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName PresentationFramework,System.Web.Extensions
$exe=if($env:TRIO_TEST_STAGE -eq '1'){'Trio.Stage.exe'}else{'Trio.exe'}
$asm=[Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $exe).Path)
$type=$asm.GetType('TrioPanel')
$script:back=$false
$goBack=if($env:TRIO_CASE -eq 'lifecycle'){[Action]{$script:back=$true}}else{$null}
$p=[Activator]::CreateInstance($type,[object[]]@('codex',$goBack,[Action]{}))
[Threading.SynchronizationContext]::SetSynchronizationContext([Windows.Threading.DispatcherSynchronizationContext]::new([Windows.Threading.Dispatcher]::CurrentDispatcher))
$flags=[Reflection.BindingFlags]'Instance,NonPublic'
$stat=[Reflection.BindingFlags]'Static,NonPublic'
function Find-TrioId($parent,[string]$name){
 if([Windows.Automation.AutomationProperties]::GetAutomationId($parent) -eq $name){return $parent}
 $count=[Windows.Media.VisualTreeHelper]::GetChildrenCount($parent)
 for($i=0;$i -lt $count;$i++){
   $x=Find-TrioId ([Windows.Media.VisualTreeHelper]::GetChild($parent,$i)) $name
   if($null -ne $x){return $x}
 }
}
function Get-TrioValue($name){$type.GetField($name,$flags).GetValue($p)}
function Sync-TrioLayout([int]$height=608){
 $size=[Windows.Size]::new(540,$height);$p.Measure($size);$p.Arrange([Windows.Rect]::new($size));$p.UpdateLayout()
 if($p.ActualWidth -ne 540 -or $p.ActualHeight -ne $height){throw 'Panel overflow'}
}
function Save-TrioCheck($name){
 Sync-TrioLayout
 if($env:TRIO_CAPTURE -ne '1'){return}
 $bmp=[Windows.Media.Imaging.RenderTargetBitmap]::new(810,912,144,144,[Windows.Media.PixelFormats]::Pbgra32)
 $bmp.Render($p)
 $enc=[Windows.Media.Imaging.PngBitmapEncoder]::new()
 $enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bmp))
 $file=[IO.File]::Create((Join-Path (Get-Location) ('.local\hive-'+$name+'.png')))
 try{$enc.Save($file)}finally{$file.Dispose()}
}
function Invoke-TrioClick([string]$name){
 Sync-TrioLayout
 $b=Find-TrioId $p $name
 if(!$b -or !$b.IsEnabled -or $b.ActualHeight -le 0){throw "Missing or disabled button $name"}
 $b.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
 $timer=[Diagnostics.Stopwatch]::StartNew()
 while((Get-TrioValue 'writing') -or (Get-TrioValue 'reading') -or (Get-TrioValue 'loadingFile')){
   [Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([Action]{},[Windows.Threading.DispatcherPriority]::Background)
   Start-Sleep -Milliseconds 20
   if($timer.ElapsedMilliseconds -gt 7000){throw "No response to $name"}
 }
 if((Get-TrioValue 'modal') -eq 'message'){throw "Panel reported error on $name"}
 Sync-TrioLayout
}
function Read-TrioData {
 $type.GetMethod('CLI',$stat).Invoke($null,@('panel '+$env:TRIO_ROOM))
}
$data=Read-TrioData
if($data.room.thread -ne 'isolated-ui-test'){throw 'Unexpected database'}
$type.GetMethod('Draw',$flags).Invoke($p,@($data))
if($env:TRIO_CASE -eq 'consent'){
 Save-TrioCheck 'ask'
 $check=Find-TrioId $p 'keep'
 if($check){throw 'Codex must not expose a persistent project grant'}
 Invoke-TrioClick 'allow'
 if((Read-TrioData).room.grant -ne 'once'){throw 'Consent not saved'}
 $type.GetMethod('Draw',$flags).Invoke($p,@($data))
 if((Get-TrioValue 'room').grant -ne 'once'){throw 'Old poll replaced grant'}
}elseif($env:TRIO_CASE -eq 'early'){
 if((Get-TrioValue 'modal') -ne 'grant'){throw 'Consent delayed until DS dispatch'}
 Invoke-TrioClick 'decline'
 $after=(Read-TrioData).room
 if($after.grant -ne 'off' -or $after.tasks[0].owner -ne 'antigravity' -or $after.tasks[1].owner -ne 'codex'){throw 'Decline affected unrelated review'}
}elseif($env:TRIO_CASE -eq 'lifecycle'){
 $free=$asm.GetType('AntigravityButton').GetMethod('FreeSlot',$stat)
 $bounds=[Windows.Rect]::new(0,0,1200,800)
 $blocked=[Windows.Rect[]]@([Windows.Rect]::new(930,0,110,40))
 $anchor=$free.Invoke($null,[object[]]@([IntPtr]::Zero,$bounds,[double]1,$blocked))
 if(!$anchor -or $anchor.Left+64 -gt 930 -or !$anchor.Fits){throw 'Independent launcher overlaps a control'}
 $full=[Windows.Rect[]]@([Windows.Rect]::new(0,0,1200,42))
 if($free.Invoke($null,[object[]]@([IntPtr]::Zero,$bounds,[double]1,$full))){throw 'No title bar space'}
 Invoke-TrioClick 'dismiss'
 $type.GetMethod('Draw',$flags).Invoke($p,@($data))
 if(Get-TrioValue 'dim'){throw 'Duplicate question'}
 Invoke-TrioClick 'grant'
 if(!(Find-TrioId $p 'keep') -or (Find-TrioId $p 'keep').IsChecked){throw 'Missing or preselected project grant'}
 (Find-TrioId $p 'keep').IsChecked=$true
 Invoke-TrioClick 'allow'
 if(!(Read-TrioData).room.remember){throw 'Project grant unavailable'}
 Invoke-TrioClick 'grant'
 Invoke-TrioClick 'forget'
 if((Read-TrioData).room.remember){throw 'Project grant not removed'}
 Invoke-TrioClick 'grant'
 Invoke-TrioClick 'stop'
 if((Read-TrioData).room.tasks[0].owner -ne 'antigravity'){throw 'Stop failed'}
 Invoke-TrioClick 'grant'
 Invoke-TrioClick 'reauthorize'
 Invoke-TrioClick 'node-antigravity'
 Invoke-TrioClick 'step-build'
 Invoke-TrioClick 'assign-build'
 Invoke-TrioClick 'confirm-assign'
 if((Read-TrioData).room.tasks[0].owner -ne 'deepseek'){throw 'Reassignment failed'}
 Invoke-TrioClick 'rooms'
 $originalPicker=Get-TrioValue 'dim'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'rooms'
 if(![Object]::ReferenceEquals($originalPicker,(Get-TrioValue 'dim'))){throw 'Task picker unnecessarily rebuilt'}
 Invoke-TrioClick 'dismiss'
 $refreshed=Read-TrioData
 $refreshed.rooms[0].rev=999
 $type.GetMethod('Draw',$flags).Invoke($p,@($refreshed))
 Invoke-TrioClick 'rooms'
 if([Object]::ReferenceEquals($originalPicker,(Get-TrioValue 'dim'))){throw 'Stale task picker after revision change'}
 Invoke-TrioClick ('room-'+$env:TRIO_OTHER)
 if((Get-TrioValue 'room').host -ne 'codex'){throw 'Wrong host'}
 Save-TrioCheck 'switched'
 Invoke-TrioClick 'node-codex'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'back'
 if(!$script:back){throw 'Back callback failed'}
}elseif($env:TRIO_CASE -eq 'picker-limit'){
 if((Get-TrioValue 'rooms').Length -ne 50){throw 'Picker is not limited to 50 tasks'}
 Invoke-TrioClick 'rooms'
 if(!(Find-TrioId $p ('room-'+$env:TRIO_ROOM))){throw 'Old pinned card missing'}
 Invoke-TrioClick ('room-'+$env:TRIO_OTHER)
 if((Get-TrioValue 'room').id -ne $env:TRIO_OTHER){throw 'Could not switch to latest card'}
 Invoke-TrioClick 'rooms'
 if(Find-TrioId $p ('room-'+$env:TRIO_ROOM)){throw 'Old card stayed pinned after switching'}
 Invoke-TrioClick 'dismiss'
}elseif($env:TRIO_CASE -eq 'queue'){
 if((Get-TrioValue 'room').phase -ne '等待调度'){throw 'Wrong queue phase'}
 if($type.GetMethod('Status',$flags).Invoke($p,@()).Label -ne '等待调度'){throw 'Not showing queue'}
 if($type.GetProperty('IsRunning',$flags).GetValue($p,$null)){throw 'Queued agent shown as working'}
 Save-TrioCheck 'queue'
 Invoke-TrioClick 'node-antigravity'
 Invoke-TrioClick 'step-review'
 Save-TrioCheck 'queue-detail'
 Invoke-TrioClick 'cancel-wait'
 if((Read-TrioData).room.tasks[0].owner -ne 'codex'){throw 'Queue not cancelled'}
}elseif($env:TRIO_CASE -eq 'module'){
 if(Get-TrioValue 'dim'){throw 'Unexpected dialog'}
 Invoke-TrioClick 'node-antigravity'
 Invoke-TrioClick 'step-module'
 if(!(Find-TrioId $p 'module-session')){throw 'Module session missing'}
 Invoke-TrioClick 'scope'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'tab-2'
}elseif($env:TRIO_CASE -eq 'delivery'){
 Invoke-TrioClick 'tab-2'
 Invoke-TrioClick 'result-0'
 if(!(Find-TrioId $p 'artifact-1')){throw 'Missing second delivery'}
 Save-TrioCheck 'artifact-list'
 Invoke-TrioClick 'artifact-0'
 $preview=Find-TrioId $p 'artifact-preview'
 if(!$preview -or !$preview.IsReadOnly -or $preview.Text -ne '已验证的新版本'){throw 'Wrong file preview'}
 if(!(Find-TrioId $p 'file-locate')){throw 'Missing Explorer button'}
 Save-TrioCheck 'artifact-preview'
 Invoke-TrioClick 'file-back'
 Invoke-TrioClick 'artifact-1'
 if((Find-TrioId $p 'artifact-preview').Text -ne '沿用上一版'){throw 'Wrong reused file'}
}elseif($env:TRIO_CASE -eq 'dual'){
 if(Find-TrioId $p 'back'){throw 'Independent board must not toggle the monitor'}
 Sync-TrioLayout
 if((Get-TrioValue 'wires').Count -ne 2){throw 'Expected two live connections'}
 if((Get-TrioValue 'sheet').ActualHeight -lt 330){throw 'Default work area too small'}
 if((Get-TrioValue 'list').ScrollableHeight -gt 0){throw 'Three agents should fit'}
 Save-TrioCheck 'dual'
 Invoke-TrioClick 'zoom'
 if((Get-TrioValue 'sheet').ActualHeight -lt 530 -or (Get-TrioValue 'wires').Count){throw 'Focus layout failed'}
 Save-TrioCheck 'dual-focus'
 Sync-TrioLayout 400
 if((Get-TrioValue 'sheet').ActualHeight -gt 334 -or (Get-TrioValue 'viewport').ScrollableHeight -gt 0){throw 'Focused tabs do not fit short screen'}
 Sync-TrioLayout
 Invoke-TrioClick 'tab-1'
 Save-TrioCheck 'dual-time'
 Invoke-TrioClick 'event-0'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'tab-2'
 Invoke-TrioClick 'result-0'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'zoom'
 if((Get-TrioValue 'tab') -ne 2 -or (Get-TrioValue 'focused')){throw 'Zoom lost the active tab'}
 Invoke-TrioClick 'tab-1'
 $history=Get-TrioValue 'list'
 $history.ScrollToVerticalOffset(85)
 Sync-TrioLayout
 $offset=$history.VerticalOffset
 if($offset -lt 70){throw 'Timeline not scrollable'}
 Invoke-TrioClick 'zoom'
 Invoke-TrioClick 'zoom'
 if([Math]::Abs((Get-TrioValue 'list').VerticalOffset-$offset) -gt 2){throw 'Zoom lost scroll position'}
 Invoke-TrioClick 'rooms'
 Invoke-TrioClick ('room-'+$env:TRIO_OTHER)
 if((Get-TrioValue 'wires').Count -ne 2){throw 'Reverse host lost a connection'}
 if($type.GetProperty('Host',$flags).GetValue($p,$null) -ne 'antigravity'){throw 'Wrong host'}
 Save-TrioCheck 'dual-reverse'
 Invoke-TrioClick 'node-codex'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'node-deepseek'
 Invoke-TrioClick 'dismiss'
}else{
 Save-TrioCheck 'active'
 Invoke-TrioClick 'expand'
 Save-TrioCheck 'expanded'
 if((Get-TrioValue 'list').ScrollableHeight -gt 0){throw 'Two subagents should fit without scrolling'}
 Invoke-TrioClick 'sat-1'
 Save-TrioCheck 'member'
 Invoke-TrioClick 'history'
 Save-TrioCheck 'history'
 Invoke-TrioClick 'tab-2'
 Save-TrioCheck 'results'
 Invoke-TrioClick 'result-0'
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'progress'
 Invoke-TrioClick 'step-build'
 if(Find-TrioId $p 'assign-build'){throw 'Reassigned a running job'}
 Invoke-TrioClick 'dismiss'
 Invoke-TrioClick 'tab-0'
 Sync-TrioLayout 400
 if((Get-TrioValue 'viewport').ScrollableHeight -le 0){throw 'Short screen cannot scroll'}
 Invoke-TrioClick 'expand'
 Invoke-TrioClick 'menu'
 Invoke-TrioClick 'authorization'
 Invoke-TrioClick 'dismiss'
}
$p.Close()
`;
async function exercise(mode,room,other=''){
 const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{
   cwd:home,windowsHide:true,env:{...process.env,TRIO_TEST_UI:'1',TRIO_CASE:mode,TRIO_ROOM:room,TRIO_OTHER:other},timeout:30000});
 let log='';for(const stream of [child.stdout,child.stderr])stream.on('data',b=>log+=b.toString().slice(0,1200));
 const exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});
 assert.equal(exit,0,log);
}
function fixture(t,api={}){
 assert.equal(fs.existsSync(file),false,'已有独立 UI 测试库，请核实');
 const c=new Core(file,Object.assign(api,{catalog}));t.after(()=>{c.close();fs.rmSync(file)});
 return c;
}
const spec={prompt:'请用 DS 编写脚本',thread:'isolated-ui-test',workspace:home,files:['fixture.mjs'],acceptance:['离线验证']};
test('原生 WPF 授权按钮 → 独立数据库 → 调度器自动续跑一次',async t=>{
 let starts=0;
 const c=fixture(t,{async ds(op){
   if(op==='deepseek_start'){starts++;return {ok:true,jobId:'ui-test'}}
   if(op==='deepseek_status')return {jobId:'ui-test',mode:'plan',status:'succeeded',workspace:fs.realpathSync(home),sessionIdVerified:true,sessionId:'fixture',finalSummary:'只读计划',actualChanges:{total:0}};
   throw Error('unexpected call');
 }});
 const r=c.create(spec);
 const run=c.run(r.id,{waitMs:12000,interval:80});
 try{await exercise('consent',r.id)}finally{if(c.read(r.id).grant==='ask')c.command(r.id,'stop');await run}
 assert.equal(starts,1);assert.equal(c.read(r.id).tasks[0].state,'planned');
});
test('原生任务切换列表保留旧选中项，切换后恢复最近 50 条',async t=>{
 const c=fixture(t),ids=[];
 for(let i=0;i<65;i++){
   const {id}=c.create({...spec,host:i%2?'antigravity':'codex',files:[],prompt:'你好',title:'任务 '+i,ds:false});
   c.command(id,'done',{task:'accept',note:'离线测试'});
   ids.push(id);
 }
 await exercise('picker-limit',ids[0],ids.at(-1));
 assert.equal(c.list().length,65);
});
test('分工时即可拒绝后续的 DS 工作，保留前置评审',async t=>{
 const c=fixture(t);
 const r=c.create({...spec,prompt:'先复核需求，使用 DS 编写脚本'});
 await exercise('early',r.id);
 assert.equal(c.read(r.id).grant,'off');
});
test('蜂巢面板切换主控与任务，授权、停止和改派使用真实 CLI',async t=>{
 const c=fixture(t);
 const r=c.create({...spec,host:'antigravity'}),other=c.create({...spec,prompt:'请复核模型设定',host:'codex',ds:false,files:[]});
 await exercise('lifecycle',r.id,other.id);
 assert.equal(c.read(r.id).grant,'auto');assert.equal(c.defaultGrant(r),false);
 assert.equal(c.read(other.id).rev,1);
});
test('排队显示等待调度，不能点亮执行中，任务详情允许取消排队',async t=>{
 const c=fixture(t);
 const {id}=c.create({...spec,prompt:'请 Neon 只读核对',reviewTask:'只读核对',files:[],ds:false});
 c.claim(id,false,'review',false,{busy:true});
 await exercise('queue',id);
 assert.equal(c.read(id).tasks[0].call,undefined);
});
test('反重力模块可查看续接状态、目标文件和产出，不弹出授权',async t=>{
 const c=fixture(t);
 const {id}=c.create({...spec,prompt:'请反重力两轮交付简单模块，生成文件',ds:false});
 const call=c.claim(id).tasks[0].call;
 const r=c.settle(id,call,{status:'success',conversation:'27a64718-4319-48d9-9ca4-07327773106e',reply:'准备交付',resumed:false,directWrite:false});
 assert.equal(r.tasks[0].round,2);
 await exercise('module',id);
});
test('交回结果按回执列出文件，预览最新暂存副本和未改文件',async t=>{
 const c=fixture(t),workspace=fs.mkdtempSync(path.join(home,'.local','ui-delivery-'));
 const staged=[];
 t.after(()=>{for(const root of [workspace,...staged])fs.rmSync(root,{recursive:true,force:true})});
 const files=['项目/验收说明.md','核对结果.csv'];
 const {id}=c.create({...spec,workspace,files,prompt:'90%给反重力，生成模块文件',ds:false});
 const deliver=(rows,resumed=false)=>c.settle(id,c.claim(id).tasks[0].call,{status:'success',conversation:'27a64718-4319-48d9-9ca4-07327773106e',
   reply:JSON.stringify({files:rows.map((row,i)=>({path:files[i],...row}))}),resumed,directWrite:false});
 const first=deliver([{content:'旧版本'},{content:'沿用上一版'}]);
 assert.equal(first.tasks[0].state,'done');
 c.command(id,'revise',{note:'只改验收说明'});
 const second=deliver([{content:'已验证的新版本'},{unchanged:true}],true);
 const root=second.tasks[0].outputRoot;
 assert.equal(path.dirname(root),path.join(home,'.local'));
 assert.ok(path.basename(root).startsWith('delivery-'+id+'-'));staged.push(root);
 await exercise('delivery',id);
 assert.equal(fs.readFileSync(path.join(workspace,files[0]),'utf8'),'旧版本');
});
test('蜂巢子代理、时间线、产出、短屏滚动，运行中禁止改派',async t=>{
 const c=fixture(t);
 const {id}=c.create({...spec,title:'绿色工厂与企业创新',prompt:'撰写报告，复核识别策略，使用 DS 生成 Word 文档',files:['稳健性检验表.docx']});
 c.command(id,'allow');
 c.command(id,'assign',{task:'review',owner:'antigravity'});
 c.settle(id,c.claim(id).tasks[0].call,{status:'success',reply:'已复核识别策略和聚类层级。'});
 c.command(id,'done',{task:'draft',note:'已核对研究假设。'});
 c.command(id,'note',{agent:'核验助手',note:'核对样本范围',state:'done'});
 c.command(id,'note',{agent:'写作助手',note:'起草结果解读',state:'running'});
 c.claim(id);
 await exercise('active',id);
 assert.equal(c.read(id).tasks[2].state,'running');
});
test('单卡双端并发，切换主控、放大还原、查看事件并保留滚动位置',async t=>{
 const c=fixture(t),cards=[];
 for(const host of ['codex','antigravity']){
   const {id}=c.create({...spec,host,workspace:host==='codex'?path.join(home,'checks','writer'):path.join(home,'checks','reverse'),title:'营收增长率核对',files:[],prompt:'同时复核两个独立问题',
     reviewTask:'核算营收从 200 万增至 230 万的增长率',dsTask:'给出增长率公式，核对分母和单位',
     reviewModel:host==='codex'?'gemini-4-neon-low':undefined});
   c.command(id,'allow');
   for(let i=0;i<9;i++)c.command(id,'note',{agent:'资料核对',state:'done',note:'核验第 '+(i+1)+' 组数据的金额单位'});
   c.claim(id,host==='antigravity');
   c.claim(id,false,'build');
   cards.push(id);
 }
 await exercise('dual',cards[0],cards[1]);
});
