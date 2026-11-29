param([string]$UninstallScript, [string]$FixtureDir)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$cases = [IO.File]::ReadAllText((Join-Path $FixtureDir 'cases.json')) | ConvertFrom-Json

# All process and task operations resolve to this fixture's in-memory model.
# Snapshots are copies so the next inspection can see a changed process.
function Get-CimInstance($ClassName, $Filter) {
    if ($ClassName -ne 'Win32_Process') { throw "Unexpected CIM class: $ClassName" }
    if ($Filter) {
        if ($Filter -notmatch '^ProcessId\s*=\s*(\d+)$') { throw "Unexpected CIM filter: $Filter" }
        $row = $model.Rows[[int]$Matches[1]]
        if ($row) { return $row.PSObject.Copy() }
        return
    }
    $model.Scans++
    if ($model.Scans -ge 3) { Set-ChangedIdentity }
    if ($model.Killed.Count -and $case.respawn) {
        $model.PostKillScans++
        # Let the first scan observe an empty installation before Hermes reconnects.
        if ($model.PostKillScans -eq 2) {
            $replacement = $model.Original.PSObject.Copy()
            $replacement.ProcessId = 8243
            $replacement.CreationDate = $replacement.CreationDate.AddSeconds(1)
            $model.Rows[$replacement.ProcessId] = $replacement
        }
    }
    foreach ($row in $model.Rows.Values) { $row.PSObject.Copy() }
}
function Set-ChangedIdentity {
    if (-not $model.Changed -and $case.change) {
        $row = $model.Rows[8242]
        if ($case.change -eq 'start') { $row.CreationDate = $row.CreationDate.AddMinutes(1) }
        if ($case.change -eq 'command') { $row.CommandLine += ' private-fixture-argument' }
        if ($case.change -eq 'child') {
            $child = $model.Rows[8201].PSObject.Copy()
            $child.ProcessId = 8250
            $child.ParentProcessId = $row.ProcessId
            $child.CreationDate = $row.CreationDate.AddSeconds(1)
            $model.Rows[$child.ProcessId] = $child
        }
        $model.Changed = $true
    }
}
function Get-Process($Id) {
    Set-ChangedIdentity
    $row = $model.Rows[[int]$Id]
    if (-not $row) { return }
    $handle = [pscustomobject]@{
        Id = $row.ProcessId; Handle = [IntPtr]1; Path = $row.ExecutablePath
        StartTime = $row.CreationDate; HasExited = $false
    }
    if ($case.handleMismatch -eq 'path') { $handle.Path = $model.Rows[8201].ExecutablePath }
    if ($case.handleMismatch -eq 'start') { $handle.StartTime = $handle.StartTime.AddMinutes(1) }
    $handle | Add-Member ScriptMethod Kill {
        [void]$model.Killed.Add($this.Id)
        $model.Rows.Remove($this.Id)
        $this.HasExited = $true
    }
    $handle | Add-Member ScriptMethod WaitForExit { param($Milliseconds) return $this.HasExited }
    $handle | Add-Member ScriptMethod Dispose {}
    return $handle
}
function Get-ScheduledTask {}
function Disable-ScheduledTask { throw 'Unexpected scheduled task update' }
function Enable-ScheduledTask { throw 'Unexpected scheduled task update' }
function Unregister-ScheduledTask { throw 'Unexpected scheduled task update' }
function Stop-Process { throw 'Unexpected Stop-Process' }
function Get-NetTCPConnection {
    if (-not $case.busy) { throw 'Unexpected port inspection' }
    [pscustomobject]@{ OwningProcess = 8300; LocalAddress = '127.0.0.1' }
}
function Invoke-RestMethod {
    if (-not $case.busy) { throw 'Unexpected host control request' }
    $model.ControlCalls++
    [pscustomobject]@{ ok = $false }
}
function Start-Sleep {}

$reports = foreach ($case in $cases) {
    $model = @{ Rows = @{}; Killed = [Collections.Generic.List[int]]::new(); ControlCalls = 0; Scans = 0; PostKillScans = 0; Changed = $false }
    foreach ($row in $case.rows) {
        $row.ProcessId = [int]$row.ProcessId
        if ($row.CreationDate) { $row.CreationDate = [DateTime]::Parse($row.CreationDate).ToUniversalTime() }
        $model.Rows[$row.ProcessId] = $row
    }
    $model.Original = $model.Rows[8242].PSObject.Copy()
    $dataDir = Join-Path $FixtureDir $case.name
    $desktopDir = Join-Path $dataDir 'desktop'
    [void][IO.Directory]::CreateDirectory($desktopDir)
    if ($case.busy) {
        $root = Join-Path $case.installDir 'resources\product'
        $hostRow = $model.Rows[8300]
        $records = @{
            deployment = @{ productRoot = $root }
            'host-identity' = @{ pid = $hostRow.ProcessId; exe = $hostRow.ExecutablePath; startedAt = $hostRow.CreationDate.ToString('o') }
            'host-control' = @{ pid = $hostRow.ProcessId; port = 64001; token = 'fixture'; root = $root; dataDir = $dataDir }
        }
        foreach ($key in $records.Keys) { [IO.File]::WriteAllText((Join-Path $desktopDir ($key + '.json')), ($records[$key] | ConvertTo-Json)) }
    }
    $codes = @(for ($pass = 0; $pass -lt $case.passes; $pass++) {
        $null = & $UninstallScript -InstallDir $case.installDir -DataDir $dataDir -Phase Prepare
        $LASTEXITCODE
    })
    [pscustomobject]@{
        name = $case.name; codes = $codes; killed = $model.Killed.ToArray(); survivors = @($model.Rows.Keys)
        controlCalls = $model.ControlCalls; log = [IO.File]::ReadAllText((Join-Path $desktopDir 'uninstall.log'))
    }
}
ConvertTo-Json -InputObject @($reports) -Compress -Depth 4
