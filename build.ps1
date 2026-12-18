param([switch]$PanelOnly,[switch]$Stage,[switch]$WithMonitor)
$ErrorActionPreference='Stop'
if($WithMonitor -and ($PanelOnly -or $Stage)){throw 'Use -WithMonitor only for a full build.'}
Set-Location -LiteralPath $PSScriptRoot
$fx="$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
$refs='WindowsBase','PresentationFramework','PresentationCore','UIAutomationClient','UIAutomationTypes' | ForEach-Object {"/r:$fx\WPF\$_.dll"}
function Build-TrioDesktop([string]$OutFile,[string[]]$Inputs){
  $assets='codex.png','deepseek.png','antigravity.png','LICENSE.txt' | ForEach-Object {"/resource:assets\$_,$_"}
  & "$fx\csc.exe" /nologo /r:System.Xaml.dll /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$OutFile" /r:System.Web.Extensions.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll @refs @assets @Inputs
  if($LASTEXITCODE){throw 'Compilation failed'}
}
[void][IO.Directory]::CreateDirectory((Join-Path $PSScriptRoot '.local'))
$target=if($Stage){'Trio.Stage.exe'}else{'Trio.exe'}
Build-TrioDesktop $target @('Panel.cs','HiveVisuals.cs','HiveBoard.cs','HiveDetails.cs','AntigravityButton.cs')
if(!$WithMonitor){return}
if(!(Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\CodexMonitor\build.ps1') -PathType Leaf)){
  throw 'Trio built successfully. The optional sibling CodexMonitor project is missing.'
}
# Build one monitor. The legacy entry is a hard link on this installation.
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..\CodexMonitor')
try {
  & .\build.ps1
} finally {
  Pop-Location
}
