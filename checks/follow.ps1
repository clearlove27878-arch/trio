param([string]$Exe="Trio.exe")
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName PresentationFramework,UIAutomationClient,UIAutomationTypes,System.Windows.Forms
$asm=[Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $Exe).Path)
$ty=$asm.GetType('AntigravityButton')
$private=[Reflection.BindingFlags]'Instance,NonPublic'
$static=[Reflection.BindingFlags]'Static,NonPublic'
$main=$asm.GetType('TrioPanel')
try{[void]$main.GetMethod('SetProcessDpiAwarenessContext',$static).Invoke($null,@([IntPtr](-4)))}catch{}
$application=[Windows.Application]::new()
$application.ShutdownMode='OnExplicitShutdown'
$watch=[Activator]::CreateInstance($ty,$true)
function Get-WidgetPart($name){$ty.GetField($name,$private).GetValue($watch)}
function Set-WidgetPart($name,$value){$ty.GetField($name,$private).SetValue($watch,$value)}
function Read-WidgetBounds([IntPtr]$handle){
  $argv=[object[]]@($handle,$null)
  if(!$ty.GetMethod('GetWindowRect',$static).Invoke($null,$argv)){throw 'no window'}
  return $argv[1]
}
function Pump-WidgetEvents {
  $frame=[Windows.Threading.DispatcherFrame]::new()
  [void][Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvoke([Windows.Threading.DispatcherPriority]::Background,[Action]{$frame.Continue=$false})
  [Windows.Threading.Dispatcher]::PushFrame($frame)
}
(Get-WidgetPart 'timer').Stop()
[void]$ty.GetMethod('UnhookWinEvent',$static).Invoke($null,@((Get-WidgetPart 'focusHook')))
Set-WidgetPart 'focusHook' ([IntPtr]::Zero)
# Drain the startup foreground check before attaching the non-activating fixture.
Set-WidgetPart 'exiting' $true
Pump-WidgetEvents
Set-WidgetPart 'exiting' $false
(Get-WidgetPart 'panel').Opacity=0
(Get-WidgetPart 'chip').Opacity=0
$script=@'
$ErrorActionPreference='Stop'
Add-Type -AssemblyName PresentationFramework
$w=[Windows.Window]::new()
$w.WindowStyle='None';$w.ResizeMode='NoResize';$w.ShowInTaskbar=$false;$w.ShowActivated=$false
$w.AllowsTransparency=$true;$w.Background=[Windows.Media.Brushes]::Transparent;$w.Opacity=0
$w.Left=80;$w.Top=60;$w.Width=980;$w.Height=660
$w.Show()
[IO.File]::WriteAllText($env:TRIO_TEST_HANDLE,[Windows.Interop.WindowInteropHelper]::new($w).Handle.ToInt64().ToString())
$timer=[Windows.Threading.DispatcherTimer]::new();$timer.Interval=[TimeSpan]::FromSeconds(22)
$timer.add_Tick({$w.Close()});$timer.Start()
$w.add_Closed({[Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()})
[Windows.Threading.Dispatcher]::Run()
'@
$tmp=[IO.Path]::Combine((Resolve-Path -LiteralPath .\.local).Path,('window-'+[guid]::NewGuid().ToString('N')+'.txt'))
$env:TRIO_TEST_HANDLE=$tmp
$child=Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-STA','-EncodedCommand',[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))) -PassThru
try{
 for($i=0;$i -lt 60;$i++){if((Test-Path -LiteralPath $tmp) -and (Get-Item -LiteralPath $tmp).Length){break};Start-Sleep -Milliseconds 100}
 $window=[IntPtr]([long]([IO.File]::ReadAllText($tmp).Trim()))
 $pidArgs=@($window,0)
 [void]$ty.GetMethod('GetWindowThreadProcessId',$static).Invoke($null,$pidArgs)
 if($pidArgs[1] -ne $child.Id){throw 'refuse non-test window'}
 $ty.GetMethod('Track',$private).Invoke($watch,@($window))
 if((Get-WidgetPart 'positionHook') -eq [IntPtr]::Zero){throw 'location hook missing'}
 $start=Read-WidgetBounds $window
 $anchor=[Activator]::CreateInstance($ty.GetNestedType('Anchor',[Reflection.BindingFlags]::NonPublic),$true)
 $ratio=$ty.GetMethod('GetDpiForWindow',$static).Invoke($null,@($window))/96.0
 $anchor.Scale=$ratio;$anchor.Host=$window;$anchor.TitleEdge=$start.l+200*$ratio
 $anchor.Bar=[Windows.Rect]::new(($start.r-360*$ratio),($start.t+6*$ratio),(260*$ratio),(28*$ratio))
 $anchor.MeterPanel=[Windows.Rect]::Empty
 Set-WidgetPart 'measured' $anchor;Set-WidgetPart 'measuredBounds' $start;Set-WidgetPart 'placedBounds' $start
 $ty.GetMethod('FollowBounds',$private).Invoke($watch,@())
 $ty.GetMethod('PlacePanel',$private).Invoke($watch,@())
 Pump-WidgetEvents
 if(!(Get-WidgetPart 'panel').IsVisible -or !(Get-WidgetPart 'chip').IsVisible){throw 'fixture hidden before movement'}
 $chipHandle=Get-WidgetPart 'chipHandle';$panelHandle=Get-WidgetPart 'panelHandle'
 $origChip=Read-WidgetBounds $chipHandle;$origPanel=Read-WidgetBounds $panelHandle
 $move=$ty.GetMethod('SetWindowPos',$static)
 $errors=0;$samples=@()
 foreach($i in 1..24){
   $left=$start.l+(($i*13)%101);$top=$start.t+(($i*9)%67)
   $width=$start.r-$start.l+(($i*11)%107);$height=$start.b-$start.t
   $time=[Diagnostics.Stopwatch]::StartNew()
   if(!$move.Invoke($null,@($window,[IntPtr]::Zero,$left,$top,$width,$height,[uint32]20))){throw 'failed to move test window'}
   $rect=Read-WidgetBounds $window
   do{
     Pump-WidgetEvents
     $got=Read-WidgetBounds $chipHandle;$view=Read-WidgetBounds $panelHandle
     $dx=$rect.r-$start.r;$dy=$rect.t-$start.t
     $ok=([Math]::Abs($got.l-$origChip.l-$dx) -le 1 -and [Math]::Abs($got.t-$origChip.t-$dy) -le 1 -and [Math]::Abs($view.l-$origPanel.l-$dx) -le 1 -and [Math]::Abs($view.t-$origPanel.t-$dy) -le 1)
   }while(!$ok -and $time.ElapsedMilliseconds -lt 200)
   if(!$ok){$errors++;if($errors -le 2){"mismatch $i chip=($($got.l-$origChip.l),$($got.t-$origChip.t)) panel=($($view.l-$origPanel.l),$($view.t-$origPanel.t)) expect=($dx,$dy)"}}
   $samples+=$time.Elapsed.TotalMilliseconds
 }
 $sorted=$samples|Sort-Object
 "moves=24 errors=$errors median_ms=$([math]::Round($sorted[12],2)) p95_ms=$([math]::Round($sorted[22],2)) dpi=$($ratio*96)"
 if($errors){throw 'Position mismatch'}
 # SWP_HIDEWINDOW / SWP_SHOWWINDOW without activating, moving or resizing.
 if(!$move.Invoke($null,@($window,[IntPtr]::Zero,0,0,0,0,[uint32]151))){throw 'cannot hide test host'}
 $ty.GetMethod('FollowBounds',$private).Invoke($watch,@())
 if((Get-WidgetPart 'panel').IsVisible -or (Get-WidgetPart 'chip').IsVisible){throw 'companion left visible'}
 if(!$move.Invoke($null,@($window,[IntPtr]::Zero,0,0,0,0,[uint32]87))){throw 'cannot show test host'}
 $ty.GetMethod('FollowBounds',$private).Invoke($watch,@())
 Pump-WidgetEvents
 $restored=Read-WidgetBounds $chipHandle
 if(!(Get-WidgetPart 'chip').IsVisible -or (Get-WidgetPart 'panel').IsVisible -or [Math]::Abs($restored.l-$got.l) -gt 1 -or [Math]::Abs($restored.t-$got.t) -gt 1){throw 'incorrect restore'}
 "PASS host hide and restore, chip position retained and panel closed"
}finally{
 $ty.GetMethod('ReleaseHooks',$private).Invoke($watch,@())
 if(!$child.HasExited){Stop-Process -InputObject $child -Force;[void]$child.WaitForExit(3000)}
 if(Test-Path -LiteralPath $tmp){Remove-Item -LiteralPath $tmp -Force}
}
