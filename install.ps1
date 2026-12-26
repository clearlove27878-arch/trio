# Run without arguments for a read-only preview. -Apply explicitly installs for this user.
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Verify,
  [string]$Python,
  [string]$Node,
  [string]$Codex,
  [string]$Antigravity,
  [string]$Dsh
)
$ErrorActionPreference='Stop'
if($Apply -and $Verify){throw 'Choose -Apply or -Verify.'}
$prefix=@()
if(!$Python){
  $local=Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue |
    Where-Object {$_.Source -notmatch '\\WindowsApps\\python.exe$'} | Select-Object -First 1
  if($local){$Python=$local.Source}
  elseif(Get-Command py.exe -ErrorAction SilentlyContinue){$Python='py.exe'; $prefix=@('-3')}
  else{throw 'Python 3.11+ required. Specify -Python with the full python.exe path.'}
}
if(!$Node){$Node=(Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source}
$options=@('-I','-B',(Join-Path $PSScriptRoot 'installer\install.py'),'--node',$Node)
if($Apply){$options+='--apply'}
if($Verify){$options+='--verify'}
if($Codex){$options+=@('--codex',$Codex)}
if($Antigravity){$options+=@('--agy',$Antigravity)}
if($Dsh){$options+=@('--dsh',$Dsh)}
& $Python @prefix @options
if($LASTEXITCODE -ne 0){throw "Trio setup failed ($LASTEXITCODE). Check the diagnostic above."}
