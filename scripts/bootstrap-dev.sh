#!/bin/sh
# bootstrap-dev.sh -- make a freshly cloned working tree runnable on Linux/macOS/NAS.
#
# Same contract as scripts/bootstrap-dev.ps1:
#   - never touches data/ or builds a Docker image
#   - sets core.hooksPath so the boundary hooks are active
#   - creates .venv, installs backend editable + dev extras
#   - installs frontend deps (npm ci when package-lock.json exists)
#   - copies .env.example -> .env when .env is missing
#
# Usage:  sh scripts/bootstrap-dev.sh
#         sh scripts/bootstrap-dev.sh --skip-python --skip-node

set -e

skip_python=0
skip_node=0
for arg in "$@"; do
  case "$arg" in
    --skip-python) skip_python=1 ;;
    --skip-node)   skip_node=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo"

say()  { printf '\n=== %s ===\n' "$1"; }
ok()   { printf '  [ok]   %s\n' "$1"; }
warn() { printf '  [warn] %s\n' "$1"; }
bad()  { printf '  [fail] %s\n' "$1"; }

echo "NASPilot - dev bootstrap (POSIX)"
echo "repo: $repo"

# --------------------------------------------------------- git boundary hook
say 'Git boundary hook'
if [ -f "$repo/.githooks/pre-commit" ]; then
  git config core.hooksPath .githooks
  ok 'core.hooksPath = .githooks (pre-commit + pre-push guards active)'
  [ -f "$repo/.githooks/pre-push" ] || warn '.githooks/pre-push missing - tests will not run before push'
else
  warn '.githooks/pre-commit missing - boundary guard NOT active'
fi

# ---------------------------------------------------------------- toolchain
say 'Toolchain'

py=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1; then
    ver=$("$cand" -c 'import sys;print("%d.%d.%d"%sys.version_info[:3])' 2>/dev/null || true)
    if [ -n "$ver" ]; then py="$cand"; pyver="$ver"; break; fi
  fi
done
if [ -n "$py" ]; then
  ok "python $pyver via '$py'"
  major=$(printf '%s' "$pyver" | cut -d. -f1)
  minor=$(printf '%s' "$pyver" | cut -d. -f2)
  if [ "$major" -lt 3 ] || { [ "$major" -eq 3 ] && [ "$minor" -lt 11 ]; }; then
    bad 'need Python 3.11+ (backend/pyproject.toml requires-python)'
  fi
else
  bad 'python3 not found on PATH'
fi

if command -v node >/dev/null 2>&1; then
  nv=$(node --version | sed 's/^v//')
  nmajor=$(printf '%s' "$nv" | cut -d. -f1)
  if [ "$nmajor" -ge 20 ]; then ok "node $nv"; else bad "node $nv - need 20+"; fi
else
  bad 'node not found on PATH'
fi

if command -v git >/dev/null 2>&1; then
  ok "git $(git --version | sed 's/git version //')"
else
  bad 'git not found'
fi

if command -v docker >/dev/null 2>&1; then
  dv=$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)
  if [ -n "$dv" ]; then ok "docker server $dv"; else warn 'docker CLI present, daemon not running'; fi
else
  warn 'docker not found (optional; verification can run in the existing container)'
fi

# ------------------------------------------------------------------- backend
if [ "$skip_python" -eq 0 ]; then
  say 'Python environment'
  if [ -x "$repo/.venv/bin/python" ]; then
    ok '.venv already exists'
  else
    echo '  creating .venv ...'
    "$py" -m venv "$repo/.venv"
    ok '.venv created'
  fi
  "$repo/.venv/bin/python" -m pip install --upgrade pip --quiet
  # Editable install of backend + dev extras: this is what puts `app` on
  # sys.path so `pytest backend/tests` works from the repo root.
  if "$repo/.venv/bin/python" -m pip install -e "$repo/backend[dev]" --quiet; then
    ok 'backend deps installed (editable)'
  else
    bad 'pip install failed - see output above'
  fi
fi

# -------------------------------------------------------------------- frontend
if [ "$skip_node" -eq 0 ]; then
  say 'Frontend dependencies'
  if [ -d "$repo/frontend/node_modules" ]; then
    ok 'node_modules already present'
  else
    (
      cd "$repo/frontend"
      if [ -f package-lock.json ]; then npm ci; else npm install; fi
    ) && ok 'frontend deps installed' || bad 'npm install failed'
  fi
fi

# ------------------------------------------------------------------- env file
say 'Local configuration'
if [ -f "$repo/.env.example" ] && [ ! -f "$repo/.env" ]; then
  cp "$repo/.env.example" "$repo/.env"
  ok '.env created from .env.example (never commit it)'
elif [ -f "$repo/.env" ]; then
  ok '.env already exists'
else
  warn '.env.example missing - nothing to copy'
fi

# ------------------------------------------------------------------ data dir
say 'Runtime data (local only - never copied between devices)'
if [ -f "$repo/data/naspilot.db" ]; then
  ok 'existing data/ found - accounts and settings are reused'
else
  mkdir -p "$repo/data"
  warn 'data/ is empty: first start creates the DB and generates data/secret_key'
  warn 'moving machines: copy data/naspilot.db + data/secret_key TOGETHER (pair required)'
fi
if [ -f "$repo/data/secret_key" ]; then
  ok 'data/secret_key present'
else
  warn 'no data/secret_key yet - generated on first start'
fi

# ---------------------------------------------------------------- next steps
say 'Verify'
if [ -x "$repo/.venv/bin/python" ]; then
  "$repo/.venv/bin/python" -m pytest backend/tests -q || warn 'backend tests failed'
fi
( cd "$repo/frontend" && npm test ) || warn 'frontend tests failed'

say 'Next steps'
cat <<'EOF'
  Read HANDOFF.md (state) and AGENTS.md (rules) before making changes.
  Multi-device sync boundary: docs/guides/MULTI_DEVICE_SYNC.md

  Local dev:
    .venv/bin/python -m pytest backend/tests -q
    cd frontend; npm test

  Verify a frontend change in the running container (no image build):
    cd frontend; npm run build; docker cp ./dist/. naspilot:/app/backend/frontend/dist/

  Check the boundary any time:
    .venv/bin/python scripts/check_sync_boundary.py
    powershell -ExecutionPolicy Bypass -File scripts/handoff-status.ps1
EOF
