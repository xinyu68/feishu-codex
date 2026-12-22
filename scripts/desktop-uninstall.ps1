param(
    [Parameter(Mandatory=$true)][string]$InstallDir,
    [ValidateSet('Prepare', 'Cleanup', 'ClearData')][string]$Phase = 'Prepare',
    [string]$DataDir = $(if ($env:FEISHU_CODEX_DATA_DIR) { $env:FEISHU_CODEX_DATA_DIR } else { Join-Path $env:USERPROFILE '.feishu-codex' })
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($InstallDir -eq [IO.Path]::GetPathRoot($InstallDir).TrimEnd('\')) { throw '安装目录无效。' }
$productRoot = Join-Path $InstallDir 'resources\product'
$appExe = Join-Path $InstallDir 'Feishu Codex.exe'
$nodeExe = Join-Path $InstallDir 'resources\node\node.exe'
$notifyScript = Join-Path $productRoot 'build\server\notify-mcp.js'
$consoleHostExe = Join-Path ([Environment]::SystemDirectory) 'conhost.exe'
$DataDir = [IO.Path]::GetFullPath($DataDir)
$taskName = 'Feishu Codex Desktop Host'
$ownedTask = $null
$restoreTask = $false

function Read-State($Name) {
    $file = Join-Path $DataDir ('desktop\' + $Name + '.json')
    if (Test-Path -LiteralPath $file -PathType Leaf) { return [IO.File]::ReadAllText($file) | ConvertFrom-Json }
    return $null
}
function Write-UninstallLog($Message) {
    $directory = Join-Path $DataDir 'desktop'
    [IO.Directory]::CreateDirectory($directory) | Out-Null
    [IO.File]::AppendAllText((Join-Path $directory 'uninstall.log'), ([DateTime]::UtcNow.ToString('o') + ' ' + $Message + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
}
function Get-LiveIdentity($Identity) {
    if (-not $Identity -or $Identity.pid -le 0 -or -not $Identity.exe -or -not $Identity.startedAt) { return $null }
    $candidate = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$Identity.pid)" -ErrorAction Stop
    if (Test-ProcessIdentity $Identity $candidate) { return $Identity }
    return $null
}
function Find-OwnedTask {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    if (-not $task -or @($task.Actions).Count -ne 1) { return $null }
    $action = $task.Actions[0]
    $expected = '//B //NoLogo "' + (Join-Path $productRoot 'scripts\desktop-host.vbs') + '" "' + $productRoot + '" "' + $nodeExe + '" "' + $DataDir + '"'
    $current = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($action.Execute -ine (Join-Path $env:SystemRoot 'System32\wscript.exe') -or $action.WorkingDirectory -ine $productRoot -or $action.Arguments -ine $expected) { return $null }
    $owner = [string]$task.Principal.UserId
    if ($owner -ne $current.User.Value) {
        try { $owner = ([Security.Principal.NTAccount]::new($owner)).Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { return $null }
    }
    if ($owner -ne $current.User.Value) { return $null }
    return $task
}

function Get-InstallProcesses($Snapshot = @(Get-CimInstance Win32_Process -ErrorAction Stop)) {
    $Snapshot | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $appExe -or $_.ExecutablePath.StartsWith($InstallDir + '\resources\', [StringComparison]::OrdinalIgnoreCase)) }
}
function Format-ProcessList($Processes) {
    return ($Processes | ForEach-Object { '{0} (PID {1})' -f $_.Name, $_.ProcessId }) -join ', '
}
function Test-NotifyLeaf($Process, $Snapshot) {
    if (-not [string]::Equals($Process.ExecutablePath, $nodeExe, [StringComparison]::OrdinalIgnoreCase) -or -not $Process.CreationDate -or -not $Process.CommandLine) { return $false }
    foreach ($child in $Snapshot) {
        if ($child.ParentProcessId -ne $Process.ProcessId) { continue }
        # A hidden Windows console may attach its own system conhost to Node.
        # Verify it is a leaf and leave its lifetime to Windows.
        if (-not [string]::Equals($child.ExecutablePath, $consoleHostExe, [StringComparison]::OrdinalIgnoreCase) -or
            -not [string]::Equals($child.Name, 'conhost.exe', [StringComparison]::OrdinalIgnoreCase) -or
            -not $child.CreationDate -or $child.CreationDate -lt $Process.CreationDate) { return $false }
        foreach ($item in $Snapshot) {
            if ($item.ParentProcessId -eq $child.ProcessId) { return $false }
        }
    }
    if (-not ('FeishuInstaller.NotifyCommand' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace FeishuInstaller {
    public static class NotifyCommand {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern IntPtr CommandLineToArgvW(string command, out int count);
        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr memory);

        public static bool Matches(string command, string node, string script) {
            int count;
            IntPtr argv = CommandLineToArgvW(command, out count);
            if (argv == IntPtr.Zero) return false;
            try {
                return count == 2 &&
                    String.Equals(Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv)), node, StringComparison.OrdinalIgnoreCase) &&
                    String.Equals(Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, IntPtr.Size)), script, StringComparison.OrdinalIgnoreCase);
            } finally { LocalFree(argv); }
        }
    }
}
'@
    }
    return [FeishuInstaller.NotifyCommand]::Matches($Process.CommandLine, $nodeExe, $notifyScript)
}
function Stop-NotifyLeaf($Candidate, $WaitDeadline) {
    $identity = Get-ProcessIdentity $Candidate
    $handle = Get-Process -Id $identity.pid -ErrorAction SilentlyContinue
    if (-not $handle) { return }
    $refusal = '无法安全退出通知 MCP，操作已取消：' + (Format-ProcessList $Candidate)
    try {
        # Retain this specific process while re-reading its command and children.
        $null = $handle.Handle
        if ($handle.HasExited) { return }
        $snapshot = @(Get-CimInstance Win32_Process -ErrorAction Stop)
        $live = $snapshot | Where-Object ProcessId -eq $identity.pid
        $ticks = $handle.StartTime.ToUniversalTime().Ticks
        if ($handle.Id -ne $identity.pid -or -not [string]::Equals($handle.Path, $identity.exe, [StringComparison]::OrdinalIgnoreCase) -or
            ($ticks - ($ticks % 10)) -ne $Candidate.CreationDate.ToUniversalTime().Ticks -or
            -not (Test-ProcessIdentity $identity $live) -or
            -not [string]::Equals($Candidate.CommandLine, $live.CommandLine, [StringComparison]::Ordinal) -or
            -not (Test-NotifyLeaf $live $snapshot)) {
            throw $refusal
        }
        $handle.Kill()
        $wait = [Math]::Max(0, [int]($WaitDeadline - [DateTime]::UtcNow).TotalMilliseconds)
        [void]$handle.WaitForExit($wait)
    } catch {
        if (-not $handle.HasExited) { throw $refusal }
        return
    } finally { $handle.Dispose() }
    Write-UninstallLog ('已请求退出本安装的通知 MCP：' + (Format-ProcessList $Candidate))
}
function Confirm-InstallProcessesStopped {
    $snapshot = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $remaining = @(Get-InstallProcesses $snapshot)
    if ($remaining.Count -and $Phase -in @('Prepare', 'Cleanup')) {
        $unknown = @($remaining | Where-Object { -not (Test-NotifyLeaf $_ $snapshot) })
        if ($unknown.Count) { throw ('安装目录仍被进程使用，请关闭后重试：' + (Format-ProcessList $unknown)) }
        $waitDeadline = [DateTime]::UtcNow.AddSeconds(2)
        foreach ($candidate in $remaining) { Stop-NotifyLeaf $candidate $waitDeadline }
        $remaining = @(Get-InstallProcesses)
    }
    if ($remaining.Count) { throw ('安装目录仍被进程使用，请关闭后重试：' + (Format-ProcessList $remaining)) }
    if ($Phase -in @('Prepare', 'Cleanup')) {
        # The old uninstaller also checks for open executables. Refuse a gateway
        # that immediately respawns its helper instead of repeatedly killing it.
        Start-Sleep -Milliseconds 1500
        $remaining = @(Get-InstallProcesses)
        if ($remaining.Count) { throw ('安装目录再次被进程使用，请暂停占用后重试：' + (Format-ProcessList $remaining)) }
    }
}

try {
    Write-UninstallLog ('开始 ' + $Phase + '：' + $InstallDir)
    . (Join-Path $PSScriptRoot 'desktop-process-tree.ps1')
    . (Join-Path $PSScriptRoot 'desktop-service-listeners.ps1')
    $deployment = Read-State 'deployment'
    $control = Read-State 'host-control'
    $ownsData = $deployment -and $deployment.productRoot -ieq $productRoot
    if ($Phase -eq 'ClearData' -and -not $ownsData) {
        foreach ($name in @('host', 'runtime', 'bridge', 'relay', 'desktop')) {
            if (Get-LiveIdentity (Read-State ($name + '-identity'))) { throw '保留的数据仍被其他安装使用，未清除任何数据。' }
        }
        if (@(Get-BlockingServiceListeners -DataDir $DataDir).Count) { throw '仍有本机服务正在运行，未清除任何数据。' }
    }
    if ($ownsData -and $control -and ($control.root -ine $productRoot -or $control.dataDir -ine $DataDir)) { throw '后台归属不一致，请打开应用恢复连接后重试。' }
    $serviceTrees = @()
    $serviceIdentities = @()
    $hostIdentity = $null
    if ($ownsData) {
        foreach ($name in @('host', 'runtime', 'bridge', 'relay')) {
            $identity = Get-LiveIdentity (Read-State ($name + '-identity'))
            if ($identity) {
                $serviceIdentities += $identity
                $serviceTrees += @(Get-OwnedProcessTree $identity)
                if ($name -eq 'host') { $hostIdentity = $identity }
            }
        }
    }
    # Capture before the host requests a normal window close: Electron children
    # may survive even when their parent has already exited.
    $desktopIdentity = if ($ownsData) { Get-LiveIdentity (Read-State 'desktop-identity') } else { $null }
    $desktopTree = if ($desktopIdentity) { @(Get-OwnedProcessTree $desktopIdentity) } else { @() }
    Write-UninstallLog ('退出检查：后台 PID=' + $hostIdentity.pid + '，桌面 PID=' + $desktopIdentity.pid + '，服务进程数=' + $serviceTrees.Count + '，桌面进程数=' + @($desktopTree).Count)
    if (-not $hostIdentity -and ($serviceIdentities.Count -or $desktopIdentity)) { throw '后台控制服务不可用，但仍有本应用启动的进程。请打开 Feishu Codex 恢复连接并退出全部服务，再重试卸载。' }
    if ($hostIdentity) {
        if (-not $control -or $control.pid -ne $hostIdentity.pid -or -not $control.token -or $control.port -lt 1024 -or $control.port -gt 65535) { throw '后台控制记录无效，已取消卸载。' }
        $listeners = @(Get-NetTCPConnection -LocalPort $control.port -State Listen -ErrorAction SilentlyContinue)
        if (-not $listeners.Count -or @($listeners | Where-Object { $_.OwningProcess -ne $hostIdentity.pid -or $_.LocalAddress -ne '127.0.0.1' }).Count) { throw '无法确认后台控制端口，已取消卸载。' }
    }
    $ownedTask = Find-OwnedTask
    if ($ownedTask) {
        $restoreTask = $ownedTask.Settings.Enabled
        Disable-ScheduledTask -TaskName $taskName -TaskPath '\' | Out-Null
    }
    # Close only this installation's shell, so it cannot reopen the host while
    # we wait for its authenticated shutdown. Codex tasks run in the host.
    $shells = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ExecutablePath -ieq $appExe })
    $shellTrees = @()
    foreach ($shell in $shells) { $shellTrees += @(Get-OwnedProcessTree (Get-ProcessIdentity $shell)) }
    Stop-OwnedProcessTree $shellTrees
    if ($hostIdentity) {
        try {
            $result = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $control.port + '/control') -Method Post -Headers @{ 'X-Host-Token' = $control.token } -ContentType 'application/json' -Body '{"action":"shutdownAll","uninstall":true}' -TimeoutSec 120
        } catch {
            $message = '无法安全退出后台，已取消卸载。请打开应用查看任务状态后重试。'
            $httpError = $_
            try {
                $body = $httpError.ErrorDetails.Message
                if (-not $body -and $httpError.Exception.Response) {
                    $reader = [IO.StreamReader]::new($httpError.Exception.Response.GetResponseStream(), [Text.Encoding]::UTF8)
                    try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
                }
                $detail = $body | ConvertFrom-Json
                if ($detail.error) { $message = $detail.error }
            } catch {}
            throw $message
        }
        if ($result.ok -ne $true) { throw '后台尚未确认退出，已取消卸载。' }
        # Only after the idle barrier and successful graceful shutdown may any
        # captured survivors be ended. No image-wide taskkill is used.
        Start-Sleep -Milliseconds 500
        if (-not $result.PSObject.Properties['closedDesktop'] -or $result.closedDesktop) {
            Stop-OwnedProcessTree $desktopTree
        } else {
            # A separately opened Codex is allowed to remain open. Do not sweep
            # its children even if a stale desktop record still exists.
            $preserved = @($desktopTree | ForEach-Object { $_.pid })
            $serviceTrees = @($serviceTrees | Where-Object { $_.pid -notin $preserved })
            $savedDesktop = Read-State 'desktop-identity'
            if ($desktopIdentity -and $savedDesktop.pid -eq $desktopIdentity.pid -and $savedDesktop.exe -ieq $desktopIdentity.exe -and $savedDesktop.startedAt -eq $desktopIdentity.startedAt) {
                Remove-Item -LiteralPath (Join-Path $DataDir 'desktop\desktop-identity.json') -Force
            }
        }
        Stop-OwnedProcessTree $serviceTrees
    }
    Confirm-InstallProcessesStopped
    if ($ownedTask) {
        if (-not (Find-OwnedTask)) { throw '后台启动项已变化，已取消清理。' }
        Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false
        $restoreTask = $false
        Write-UninstallLog '已移除本安装的后台计划任务。'
    }
    if ($Phase -eq 'Cleanup') {
        $linkSetup = Join-Path $PSScriptRoot 'desktop-link.ps1'
        if (Test-Path -LiteralPath $linkSetup) { & $linkSetup -Mode Restore -Root $productRoot -DataDir $DataDir }
        $runKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run', $true)
        try {
            if ($runKey) {
                foreach ($name in $runKey.GetValueNames()) {
                    $value = [string]$runKey.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                    if ($value -ieq ('"' + $appExe + '"') -or $value -ieq $appExe) { $runKey.DeleteValue($name, $false); Write-UninstallLog '已移除本安装的开机启动项。' }
                }
            }
        } finally { if ($runKey) { $runKey.Dispose() } }
    }
    Write-UninstallLog '退出检查通过；Codex 账号、配置和历史记录保持不变。'
    if ($Phase -eq 'ClearData') {
        if (@(Get-BlockingServiceListeners -DataDir $DataDir).Count) { throw '仍有本机服务正在运行，未清除任何数据。' }
        . (Join-Path $PSScriptRoot 'desktop-clear-data.ps1')
        Remove-FeishuApplicationData -DataDir $DataDir
    }
    Write-Output '已安全关闭本应用及其服务。'
    exit 0
} catch {
    if ($restoreTask -and (Find-OwnedTask)) { Enable-ScheduledTask -TaskName $taskName -TaskPath '\' | Out-Null }
    Write-UninstallLog ('操作中止：' + $_.Exception.Message)
    Write-Output $_.Exception.Message
    exit 1
}
