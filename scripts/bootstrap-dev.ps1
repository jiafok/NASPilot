# bootstrap-dev.ps1 -- make a freshly cloned working tree runnable on Windows.
#
# Deliberately does NOT: touch data/, build any Docker image, run any packer,
# pull any credential. It only sets the git hook path, creates the Python venv,
# installs deps, installs frontend deps, and reports what a first start will
# generate.
#
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bootstrap-dev.ps1
#         powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bootstrap-dev.ps1 -SkipPython -SkipNode
[CmdletBinding()]
param(
    [switch]$SkipPython,
    [switch]$SkipNode
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Write-Step($m) { Write-Host "`n=== $m ===" -ForegroundColor Cyan }
function Write-Ok($m)   { Write-Host "  [ok]   $m" -ForegroundColor Green }
function Write-Warn2($m){ Write-Host "  [warn] $m" -ForegroundColor Yellow }
function Write-Bad($m)  { Write-Host "  [fail] $m" -ForegroundColor Red }

Write-Host "NASPilot - dev bootstrap" -ForegroundColor Magenta
Write-Host "repo: $repo"

# --------------------------------------------------------- git boundary hook
# Every device must run the same guard: it refuses to commit runtime/private
# files, credential-shaped literals, or machine-absolute paths in source.
# core.hooksPath is per-clone config, so each machine has to set it once.
Write-Step 'Git boundary hook'
try {
    $hooksDir = Join-Path $repo '.githooks'
    if (Test-Path (Join-Path $hooksDir 'pre-commit')) {
        & git config core.hooksPath .githooks
        Write-Ok 'core.hooksPath = .githooks (pre-commit + pre-push guards active)'
        if (-not (Test-Path (Join-Path $hooksDir 'pre-push'))) {
            Write-Warn2 '.githooks/pre-push missing - tests will not run before push'
        }
    } else {
        Write-Warn2 '.githooks/pre-commit missing - boundary guard NOT active'
    }
} catch {
    Write-Warn2 "could not set core.hooksPath: $($_.Exception.Message)"
}

# ---------------------------------------------------------------- tool checks
Write-Step 'Toolchain'

$py = $null
foreach ($cand in @('python', 'py')) {
    $cmd = Get-Command $cand -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    try {
        $ver = & $cand -c "import sys;print('%d.%d.%d'%sys.version_info[:3])" 2>$null
        if ($LASTEXITCODE -eq 0) { $py = @{ Exe = $cand; Ver = $ver }; break }
    } catch { }
}
if ($py) {
    Write-Ok "python $($py.Ver) via '$($py.Exe)'"
    $parts = $py.Ver.Split('.')
    if ([int]$parts[0] -lt 3 -or ([int]$parts[0] -eq 3 -and [int]$parts[1] -lt 11)) {
        Write-Bad 'need Python 3.11+ (backend/pyproject.toml requires-python)'
    }
} else {
    Write-Bad 'python not found on PATH'
}

if (Get-Command node -ErrorAction SilentlyContinue) {
    $nv = (& node --version) -replace '^v', ''
    if ([int]($nv.Split('.')[0]) -ge 20) { Write-Ok "node $nv" } else { Write-Bad "node $nv - need 20+" }
} else { Write-Bad 'node not found on PATH' }

if (Get-Command git -ErrorAction SilentlyContinue) { Write-Ok "git $((& git --version) -replace 'git version ','')" }
else { Write-Bad 'git not found' }

if (Get-Command docker -ErrorAction SilentlyContinue) {
    try {
        $dv = (& docker version --format '{{.Server.Version}}' 2>$null)
        if ($dv) { Write-Ok "docker server $dv" } else { Write-Warn2 'docker CLI present, daemon not running' }
    } catch { Write-Warn2 'docker CLI present, daemon not reachable' }
} else { Write-Warn2 'docker not found (optional; verification can run in the existing container)' }

# ------------------------------------------------------------------- backend
if (-not $SkipPython) {
    Write-Step 'Python environment'
    $venv = Join-Path $repo '.venv'
    $pyExe = Join-Path $venv 'Scripts\python.exe'
    if (Test-Path $pyExe) {
        Write-Ok '.venv already exists'
    } else {
        if (-not $py) { throw 'python not found - cannot create .venv' }
        Write-Host '  creating .venv ...'
        & $py.Exe -m venv $venv
        if ($LASTEXITCODE -ne 0) { throw 'venv creation failed' }
        Write-Ok '.venv created'
    }

    # Editable install of backend + dev extras: this is what puts `app` on
    # sys.path so `pytest backend/tests` works from the repo root.
    Write-Host '  installing backend (editable + dev extras) ...'
    & $pyExe -m pip install --upgrade pip --quiet
    & $pyExe -m pip install -e ".\backend[dev]" --quiet
    if ($LASTEXITCODE -ne 0) { Write-Bad 'pip install failed - see output above' }
    else { Write-Ok 'backend deps installed (editable)' }
}

# -------------------------------------------------------------------- frontend
if (-not $SkipNode) {
    Write-Step 'Frontend dependencies'
    $fe = Join-Path $repo 'frontend'
    if (Test-Path (Join-Path $fe 'node_modules')) {
        Write-Ok 'node_modules already present'
    } else {
        Push-Location $fe
        try {
            if (Test-Path 'package-lock.json') { & npm ci } else { & npm install }
            if ($LASTEXITCODE -ne 0) { Write-Bad 'npm install failed' } else { Write-Ok 'frontend deps installed' }
        } finally { Pop-Location }
    }
}

# ------------------------------------------------------------------- env file
Write-Step 'Local configuration'
$envExample = Join-Path $repo '.env.example'
$envFile = Join-Path $repo '.env'
if ((Test-Path $envExample) -and -not (Test-Path $envFile)) {
    Copy-Item $envExample $envFile
    Write-Ok '.env created from .env.example (never commit it)'
} elseif (Test-Path $envFile) {
    Write-Ok '.env already exists'
} else {
    Write-Warn2 '.env.example missing - nothing to copy'
}

# ------------------------------------------------------------------ data dir
Write-Step 'Runtime data (local only - never copied between devices)'
$dataDir = Join-Path $repo 'data'
if (Test-Path (Join-Path $dataDir 'naspilot.db')) {
    Write-Ok 'existing data/ found - accounts and settings are reused'
} else {
    New-Item -ItemType Directory -Force $dataDir | Out-Null
    Write-Warn2 'data/ is empty: first start creates the DB and generates data/secret_key'
    Write-Warn2 'moving machines: copy data/naspilot.db + data/secret_key TOGETHER (pair required)'
}
if (Test-Path (Join-Path $dataDir 'secret_key')) {
    Write-Ok 'data/secret_key present'
} else {
    Write-Warn2 'no data/secret_key yet - generated on first start'
}

# ---------------------------------------------------------------- next steps
Write-Step 'Verify'
& $pyExe -m pytest backend/tests -q
Push-Location (Join-Path $repo 'frontend')
try { & npm test } finally { Pop-Location }

Write-Step 'Next steps'
Write-Host @'
  Read HANDOFF.md (state) and AGENTS.md (rules) before making changes.
  Multi-device sync boundary: docs/guides/MULTI_DEVICE_SYNC.md

  Local dev:
    .venv\Scripts\Activate.ps1
    .venv\Scripts\python.exe -m pytest backend/tests -q
    cd frontend; npm test

  Verify a frontend change in the running container (no image build):
    cd frontend; npm run build; docker cp .\dist\. naspilot:/app/backend/frontend/dist/

  Check the boundary any time:
    .venv\Scripts\python.exe scripts/check_sync_boundary.py
    powershell -ExecutionPolicy Bypass -File scripts\handoff-status.ps1
'@
