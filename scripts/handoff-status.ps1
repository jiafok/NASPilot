# Print a concise, read-only handover snapshot for NASPilot.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\handoff-status.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host '=== NASPilot handover status ==='
    $branch = git branch --show-current
    $head = git log -1 --format='%h %ad %s' --date=short
    Write-Host "branch: $branch"
    Write-Host "head:   $head"

    $counts = (git rev-list --left-right --count HEAD...origin/main) -split '\s+'
    if ($counts.Count -eq 2) {
        Write-Host "sync:   ahead $($counts[0]) / behind $($counts[1])"
    }

    $tracked = (git ls-files | Measure-Object).Count
    $status = @(git status --short)
    Write-Host "tracked files: $tracked"
    Write-Host "worktree changes: $($status.Count)"
    foreach ($line in $status | Select-Object -First 30) { Write-Host "  $line" }
    if ($status.Count -gt 30) { Write-Host "  ... ($($status.Count - 30) more)" }

    $forbidden = @(
        '^\.env$', '^\.env\.(?!example|deploy\.example)',
        '^data/', '^logs/', '^backend/logs/', '^backend/data/',
        '^\.venv/', '^node_modules/', '^frontend/node_modules/',
        '^frontend/dist/', '^\.patch/', '^_patch_',
        '\.db(-wal|-shm|-journal)?$', '\.(log|zip|mp4|mp3|png|jpg|jpeg)$'
    )
    $staged = @(git diff --cached --name-only)
    $bad = @($staged | Where-Object {
        $p = $_ -replace '\\', '/'
        $hit = $false
        foreach ($re in $forbidden) { if ($p -match $re) { $hit = $true; break } }
        $hit
    })
    if ($bad.Count -gt 0) {
        Write-Host 'WARNING: staged files that should not be pushed:'
        foreach ($p in $bad) { Write-Host "  $p" }
    } else {
        Write-Host 'staged content: no obvious secrets/runtime artifacts'
    }

    Write-Host 'verify commands:'
    Write-Host '  .venv\Scripts\python.exe -m pytest backend/tests -q'
    Write-Host '  node --test frontend/tests/api-refresh.test.mjs frontend/tests/sw-cache.test.mjs'
}
finally {
    Pop-Location
}
