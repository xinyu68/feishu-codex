# Shared by normal exit and the installer. Never stop processes by image name.
function Get-ProcessIdentity($Process) {
    $exe = [string]$Process.ExecutablePath
    if (-not $exe) {
        $handle = Get-Process -Id $Process.ProcessId -ErrorAction SilentlyContinue
        if (-not $handle) { return $null }
        $ticks = $handle.StartTime.ToUniversalTime().Ticks
        if (($ticks - ($ticks % 10)) -ne $Process.CreationDate.ToUniversalTime().Ticks) { throw '无法确认子进程身份。' }
        $exe = [string]$handle.Path
    }
    if (-not $exe) { throw '无法读取子进程路径。' }
    return [pscustomobject]@{ pid = [int]$Process.ProcessId; parentPid = [int]$Process.ParentProcessId; exe = $exe; startedAt = $Process.CreationDate.ToUniversalTime().ToString('o') }
}

function Test-ProcessIdentity($Identity, $Process) {
    if (-not $Process) { return $false }
    $actual = Get-ProcessIdentity $Process
    return $actual -and $actual.exe -ieq $Identity.exe -and $actual.startedAt -eq $Identity.startedAt
}

function Get-PreservedProcessIds($Snapshot, $PreserveExecutables) {
    $found = @{}
    if (-not @($PreserveExecutables).Count) { return $found }
    foreach ($candidate in $Snapshot) {
        $exe = [string]$candidate.ExecutablePath
        if (-not $exe -and @($PreserveExecutables | Where-Object { [IO.Path]::GetFileName($_) -ieq $candidate.Name }).Count) {
            $record = Get-ProcessIdentity $candidate
            if ($record) { $exe = $record.exe }
        }
        if ($exe -and $PreserveExecutables -contains $exe) { $found[[int]$candidate.ProcessId] = $candidate }
    }
    do {
        $changed = $false
        foreach ($candidate in $Snapshot) {
            $parent = $found[[int]$candidate.ParentProcessId]
            if (-not $parent -or $found.ContainsKey([int]$candidate.ProcessId)) { continue }
            if ($candidate.CreationDate.ToUniversalTime() -lt $parent.CreationDate.ToUniversalTime()) { continue }
            $found[[int]$candidate.ProcessId] = $candidate
            $changed = $true
        }
    } while ($changed)
    return $found
}

function Get-OwnedProcessTree($Identity, $Snapshot = $null, $PreserveExecutables = @(), $PreservedIds = $null) {
    if ($Identity.pid -le 0 -or -not $Identity.exe -or -not $Identity.startedAt) { throw '进程身份记录不完整。' }
    $all = if ($null -ne $Snapshot) { @($Snapshot) } else { @(Get-CimInstance Win32_Process -ErrorAction Stop) }
    $preserved = if ($null -ne $PreservedIds) { $PreservedIds } else { Get-PreservedProcessIds $all $PreserveExecutables }
    if ($preserved.ContainsKey([int]$Identity.pid)) { return }
    $root = $all | Where-Object ProcessId -eq $Identity.pid
    if (-not $root) { return }
    if (-not (Test-ProcessIdentity $Identity $root)) { throw '进程身份已发生变化，没有停止任何服务。' }
    $found = @{}
    $found[[int]$Identity.pid] = Get-ProcessIdentity $root
    do {
        $changed = $false
        foreach ($candidate in $all) {
            $parent = $found[[int]$candidate.ParentProcessId]
            if (-not $parent -or $found.ContainsKey([int]$candidate.ProcessId) -or $preserved.ContainsKey([int]$candidate.ProcessId)) { continue }
            if ($candidate.CreationDate.ToUniversalTime() -lt [DateTimeOffset]::Parse($parent.startedAt).UtcDateTime) { continue }
            $record = Get-ProcessIdentity $candidate
            if ($record) { $found[$record.pid] = $record; $changed = $true }
        }
    } while ($changed)
    $found.Values | Sort-Object { [DateTimeOffset]::Parse($_.startedAt) }
}

function Stop-OwnedProcessTree($Identities, $PreserveExecutables = @()) {
    $known = @{}
    foreach ($identity in @($Identities)) { $known[[int]$identity.pid] = $identity }
    if (-not $known.Count) { return }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        $snapshot = @(Get-CimInstance Win32_Process -ErrorAction Stop)
        $byId = @{}
        foreach ($entry in $snapshot) { $byId[[int]$entry.ProcessId] = $entry }
        $preserved = Get-PreservedProcessIds $snapshot $PreserveExecutables
        foreach ($pidToPreserve in @($preserved.Keys)) { $known.Remove($pidToPreserve) }
        $expanded = @{}
        # Expand parents first; descendants already expanded with their parent
        # must not rebuild the same subtree once per captured child.
        foreach ($identity in @($known.Values | Sort-Object { [DateTimeOffset]::Parse($_.startedAt) })) {
            if ($expanded.ContainsKey([int]$identity.pid)) { continue }
            $candidate = $byId[[int]$identity.pid]
            if (-not (Test-ProcessIdentity $identity $candidate)) { continue }
            foreach ($child in @(Get-OwnedProcessTree $identity $snapshot $PreserveExecutables $preserved)) { $known[$child.pid] = $child; $expanded[$child.pid] = $true }
        }
        $verified = @()
        $pending = @()
        $handles = @{}
        try {
            # Enumerate once per pass. Only open and verify handles for the known tree.
            foreach ($process in (Get-Process -ErrorAction Stop)) { $handles[[int]$process.Id] = $process }
            foreach ($identity in @($known.Values | Sort-Object { [DateTimeOffset]::Parse($_.startedAt) })) {
                $handle = $handles[[int]$identity.pid]
                if (-not $handle) { continue }
                try {
                    # Retain the handle: PID reuse must never redirect Kill().
                    $null = $handle.Handle
                    $ticks = $handle.StartTime.ToUniversalTime().Ticks
                    if ($handle.Path -ine $identity.exe -or ($ticks - ($ticks % 10)) -ne [DateTimeOffset]::Parse($identity.startedAt).UtcDateTime.Ticks) {
                        # A still-live recorded identity must not silently count as
                        # stopped when Windows temporarily cannot expose its path.
                        $candidate = $byId[[int]$identity.pid]
                        if (-not $handle.HasExited -and (Test-ProcessIdentity $identity $candidate)) { throw '退出前无法复核进程身份，已取消后续清理。' }
                        continue
                    }
                    $verified += $handle
                } catch {
                    if (-not $handle.HasExited) { throw }
                }
            }
            # Capture all handles first. Stopping a parent can immediately close
            # its children, making subsequent attempts to open their PIDs costly.
            foreach ($handle in $verified) {
                try {
                    if ($handle.HasExited) { continue }
                    $handle.Kill()
                    $pending += $handle
                } catch {
                    if (-not $handle.HasExited) { throw }
                }
            }
            # Request every verified process exit first. Waiting two seconds for
            # each parent before signaling its children multiplies shutdown time.
            # Retained handles protect against PID reuse throughout this shared wait.
            $waitDeadline = [DateTime]::UtcNow.AddSeconds(2)
            foreach ($handle in $pending) {
                $remaining = [Math]::Max(0, [int]($waitDeadline - [DateTime]::UtcNow).TotalMilliseconds)
                [void]$handle.WaitForExit($remaining)
            }
        } finally { foreach ($process in $handles.Values) { $process.Dispose() } }
        if (-not $pending.Count) { return }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw '仍有本应用的子进程未退出，已取消后续清理。'
}
