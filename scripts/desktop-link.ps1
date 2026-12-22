[CmdletBinding()]
param(
    [ValidateSet('Stage','Install','Restore','Status')][string]$Mode = 'Install',
    [string]$Root = (Split-Path $PSScriptRoot -Parent),
    [string]$DataDir = (Join-Path $env:USERPROFILE '.feishu-codex'),
    [string]$NodePath = (Join-Path (Split-Path $Root -Parent) 'node\node.exe'),
    [int]$BridgePort = 8790,
    [switch]$Manual,
    [switch]$RootFromRecord,
    [switch]$Enable
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$utf8 = [Text.UTF8Encoding]::new($false)
$base = Join-Path $DataDir 'desktop\native'
$record = Join-Path $base 'registration.json'
$key = 'CODEX_CLI_PATH'
function Write-LinkFile($File, $Value) {
    $temp = $File + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    [IO.File]::WriteAllText($temp, $Value, $utf8)
    Move-Item -LiteralPath $temp -Destination $File -Force
}
function Send-SettingChange {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopSetting {
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr wp, string value, uint flags, uint timeout, out IntPtr result);
}
'@
    $result = [IntPtr]::Zero
    [void][DesktopSetting]::SendMessageTimeout([IntPtr]0xffff,0x1a,[IntPtr]::Zero,'Environment',2,1500,[ref]$result)
}
$state = if (Test-Path -LiteralPath $record) { [IO.File]::ReadAllText($record) | ConvertFrom-Json }
$reg = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$current = $reg.GetValue($key,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$disabled = Join-Path $base 'disabled'
if ($Mode -eq 'Install' -and (Test-Path -LiteralPath $disabled) -and !$Enable) { throw '已恢复官方启动方式。点击重试连接可重新启用飞书接入。' }
if ($Mode -eq 'Status') { [bool]($state -and $current -eq $state.entry -and (Test-Path -LiteralPath $state.entry)); return }
if ($Mode -eq 'Restore') {
    if ($RootFromRecord -and $state) { $Root = $state.root }
    if (!$state -or $state.root -ine $Root) { return }
    if ($current -eq $state.entry) {
        if ($state.hadValue) { $reg.SetValue($key,$state.original,[Microsoft.Win32.RegistryValueKind]$state.kind) }
        else { $reg.DeleteValue($key,$false) }
        Send-SettingChange
    }
    # Don't undo changes made by the user or a subsequent installation.
    foreach ($folder in Get-ChildItem -LiteralPath $base -Directory -Filter 'link-*') {
        if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        $marker = Join-Path $folder.FullName 'enabled'
        if (Test-Path -LiteralPath $marker -PathType Leaf) { Remove-Item -LiteralPath $marker -Force }
    }
    if ($Manual) { Write-LinkFile $disabled '1' }
    Remove-Item -LiteralPath $record -Force
    return
}
if (!(Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw '找不到随应用安装的 Node.js。' }
$pkg = Get-AppxPackage -Name OpenAI.Codex | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1
if (!$pkg) { throw '未安装官方 Codex。' }
$official = Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
if (!(Test-Path -LiteralPath $official -PathType Leaf)) { throw '请先更新并启动官方 Codex。' }
[void][IO.Directory]::CreateDirectory($base)
if ((Get-Item -LiteralPath $base).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '连接目录不能是重解析点。' }
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
[IO.Directory]::SetAccessControl($base,$acl)
$wrapper = Join-Path $Root 'desktop\feishu-codex-link.exe'
$proxy = Join-Path $Root 'desktop\desktop-link.cjs'
$ws = Join-Path $Root 'node_modules\ws'
$nodeInfo = Get-Item -LiteralPath $NodePath
$signature = ((Get-FileHash -LiteralPath $wrapper).Hash + (Get-FileHash -LiteralPath $proxy).Hash + (Get-FileHash -LiteralPath "$ws\package.json").Hash + $nodeInfo.VersionInfo.FileVersion + $Root)
$hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($utf8.GetBytes($signature))).Replace('-','').Substring(0,20)
$dir = Join-Path $base ('link-' + $hash)
$entry = Join-Path $dir 'feishu-codex-link.exe'
if (!(Test-Path -LiteralPath $entry)) {
    $stage = Join-Path $base ('staging-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory("$stage\node_modules")
    Copy-Item -LiteralPath $NodePath -Destination "$stage\node.exe"
    Copy-Item -LiteralPath $ws -Destination "$stage\node_modules\ws" -Recurse
    Copy-Item -LiteralPath $wrapper,$proxy -Destination $stage
    [IO.Directory]::Move($stage,$dir)
}
if ((Get-FileHash $entry).Hash -ne (Get-FileHash $wrapper).Hash -or (Get-FileHash "$dir\desktop-link.cjs").Hash -ne (Get-FileHash $proxy).Hash) { throw '启动组件校验失败。' }
# Exercise the same package resolution as a detached browser helper before
# publishing the entry. Do not pin a path that goes stale on a Store update.
$null = & $entry --version
if ($LASTEXITCODE -ne 0) { throw '无法从当前官方 Codex 版本启动命令行组件。' }
Write-LinkFile "$dir\install.json" (@{root=$Root;dataDir=$DataDir;bridgePort=$BridgePort}|ConvertTo-Json -Compress)
Write-LinkFile "$dir\enabled" '1'
if ($Mode -eq 'Stage') { Write-Output $entry; return }
if ($Enable -and (Test-Path -LiteralPath $disabled)) { Remove-Item -LiteralPath $disabled -Force }
Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $base 'restore.ps1') -Force
$repair = '@echo off' + [Environment]::NewLine + '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0restore.ps1" -Mode Restore -Manual -DataDir "%~dp0..\.." -RootFromRecord' + [Environment]::NewLine + 'if errorlevel 1 pause'
Write-LinkFile (Join-Path $base 'Restore-Codex.cmd') $repair
if ($state -and $current -ne $state.entry -and $null -ne $current -and $current -ne $state.original) { throw 'Codex 启动路径已被其他程序修改，已保留现有设置。' }
if (!$state -or $current -ne $state.entry) {
    $kind = if ($null -ne $current) { [string]$reg.GetValueKind($key) } else { 'String' }
    $state = [pscustomobject]@{hadValue=($null -ne $current);original=$current;kind=$kind;entry=$entry;root=$Root}
}
$state.entry = $entry
$state.root = $Root
Write-LinkFile $record ($state|ConvertTo-Json -Compress)
if ($current -ne $entry) {
    $reg.SetValue($key,$entry,[Microsoft.Win32.RegistryValueKind]::String)
    Send-SettingChange
}
Write-Output $entry
