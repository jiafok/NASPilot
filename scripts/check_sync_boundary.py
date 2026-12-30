#!/usr/bin/env python3
"""Static sync-boundary probe for NASPilot.

Run locally and in CI:
    python scripts/check_sync_boundary.py

It asserts the multi-device contract described in docs/guides/MULTI_DEVICE_SYNC.md:
  * the boundary files exist and are wired up;
  * .gitignore really ignores the local-only paths (and keeps the templates);
  * no tracked file is runtime data / secret / media / build output;
  * no tracked text file carries a credential literal or a machine absolute path;
  * hooks are LF and executable in the index, and do not contain the GNU grep
    `^\\+` bug that silently disables the added-line rules.

Exit code 0 = all checks passed. Works from any working directory.
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Tracked paths that are allowed to look like runtime data. Keep this empty:
# if something belongs in git, move it under scripts/ or docs/, not under data/.
DATA_ALLOWLIST: set[str] = set()

REQUIRED_FILES = [
    ".gitattributes",
    ".gitignore",
    ".env.example",
    ".env.deploy.example",
    "AGENTS.md",
    "HANDOFF.md",
    "docs/DEV_NOTES.md",
    "docs/guides/MULTI_DEVICE_SYNC.md",
    "docs/guides/MULTI_DEVICE_AI_DEV_SCHEME.md",
    ".githooks/pre-commit",
    ".githooks/pre-push",
    "scripts/bootstrap-dev.ps1",
    "scripts/bootstrap-dev.sh",
    "scripts/check_sync_boundary.py",
]

MUST_IGNORE = [
    ".env",
    ".env.local",
    ".env.production",
    "data/naspilot.db",
    "data/naspilot.db-wal",
    "data/secret_key",
    "data/logs/x.log",
    "data/media/Video/x.mp4",
    "logs/naspilot.log",
    "backend/logs/x.log",
    "backend/data/naspilot.db",
    ".venv/pyvenv.cfg",
    "node_modules/x.js",
    "frontend/node_modules/x.js",
    "frontend/dist/index.html",
    "dist/index.html",
    ".pytest_cache/x",
    ".ruff_cache/x",
    "docker-compose.override.yml",
    ".patch/p1.py",
    "_patch_sw.py",
]

MUST_NOT_IGNORE = [
    ".env.example",
    ".env.deploy.example",
    "backend/tests/test_brand_new.py",
    "frontend/tests/api-refresh.test.mjs",
    "scripts/check_sync_boundary.py",
]

FORBIDDEN_TRACKED = [
    (re.compile(r"^\.env($|\.(?!example$|deploy\.example$))"), "env file"),
    (re.compile(r"^data/"), "runtime data directory"),
    (re.compile(r"^(logs/|backend/logs/|backend/data/)"), "runtime data directory"),
    (re.compile(r"^(\.venv/|venv/|node_modules/|frontend/node_modules/)"), "dependency tree"),
    (re.compile(r"^(dist/|frontend/dist/|build/)"), "build output"),
    (re.compile(r"^\.(patch|pytest_cache|ruff_cache|mypy_cache)/"), "local artifact dir"),
    (re.compile(r"(^|/)(secret_key|\.secret_key|id_rsa|id_ed25519|oauth_config\.json|[^/]*\.tokens\.enc)$"), "secret file"),
    (re.compile(r"\.(db|db-wal|db-shm|db-journal|log|mp4|mkv|mov|mp3|flac|zip|tar|gz|7z|pem|key|patch|diff|orig)$"), "artifact extension"),
    (re.compile(r"(^|/)_patch_[^/]*$"), "local patch artifact"),
]

CREDENTIAL_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"AIza[0-9A-Za-z_-]{30,}"),
    re.compile(r"xox[baprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"(^|[^A-Za-z0-9])sk-[A-Za-z0-9]{20,}"),
]

MACHINE_PATH = re.compile(
    r"[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9_.-]+|/home/[A-Za-z0-9_.-]+/|/Users/[A-Za-z0-9_.-]+/"
)
MACHINE_PATH_EXEMPT = re.compile(r"(^docs/|\.md$|\.bat$|\.cmd$|\.example$)")
TEXT_SUFFIXES = {
    ".py", ".pyi", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".yml", ".yaml",
    ".sh", ".ps1", ".md", ".toml", ".txt", ".cfg", ".ini", ".html", ".css", ".sql",
    ".java", ".gradle", ".properties", ".xml", ".example", ".gitignore", ".gitattributes",
}
TEXT_NAMES = {"Dockerfile", "LICENSE", ".gitignore", ".gitattributes", "pre-commit", "pre-push"}
MAX_TRACKED_BYTES = 2 * 1024 * 1024


class Probe:
    def __init__(self) -> None:
        self.passed = 0
        self.failures: list[str] = []
        self.notes: list[str] = []

    def check(self, ok: bool, label: str, detail: str = "") -> bool:
        if ok:
            self.passed += 1
        else:
            self.failures.append(f"{label}: {detail}" if detail else label)
        return ok

    def note(self, text: str) -> None:
        self.notes.append(text)


def git(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )


def is_text_file(path: Path) -> bool:
    if path.suffix.lower() in TEXT_SUFFIXES or path.name in TEXT_NAMES:
        return True
    try:
        with path.open("rb") as fh:
            return b"\x00" not in fh.read(8192)
    except OSError:
        return False


def main() -> int:
    p = Probe()
    if not (ROOT / ".git").exists():
        print("check_sync_boundary: not inside a git checkout", file=sys.stderr)
        return 2

    # 1. boundary files exist -------------------------------------------
    for rel in REQUIRED_FILES:
        p.check((ROOT / rel).is_file(), f"required file missing: {rel}")

    attrs = (ROOT / ".gitattributes").read_text(encoding="utf-8", errors="replace") if (ROOT / ".gitattributes").is_file() else ""
    attrs_rules = [
        line.strip() for line in attrs.splitlines() if line.strip() and not line.lstrip().startswith("#")
    ]
    p.check(any(line == "* -text" for line in attrs_rules), ".gitattributes must pin `* -text`")
    p.check(
        not any("text=auto" in line.replace(" ", "") for line in attrs_rules),
        ".gitattributes must not use text=auto (rewrites CRLF history)",
    )

    # 2. hooks are LF, executable in the index, and bug-free ------------
    for hook in (".githooks/pre-commit", ".githooks/pre-push"):
        hook_path = ROOT / hook
        if not hook_path.is_file():
            continue
        raw = hook_path.read_bytes()
        p.check(b"\r" not in raw, f"{hook} must be LF (CRLF breaks sh: bad interpreter)")
        p.check(raw.startswith(b"#!"), f"{hook} must start with a shebang")
        ls = git("ls-files", "-s", "--", hook).stdout.strip()
        p.check(ls.startswith("100755"), f"{hook} must be executable in the git index (100755)", ls or "not tracked")
        text = raw.decode("utf-8", errors="replace")
        if hook.endswith("pre-commit"):
            # The GNU grep bug: "^\\+" only matches the "+++ b/..." header, which
            # silently disables the added-line rules. Use "^[+]" / s/^[+]//p instead.
            p.check("s/^[+]//p" in text, f"{hook} must strip added-line prefixes with s/^[+]//p")
            p.check("-E \"^" not in text, f"{hook} must not grep with a broken anchor pattern")

    # 3. .gitignore behaviour -------------------------------------------
    for rel in MUST_IGNORE:
        res = git("check-ignore", "-q", rel)
        p.check(res.returncode == 0, f".gitignore must ignore: {rel}")
    for rel in MUST_NOT_IGNORE:
        res = git("check-ignore", "-q", rel)
        p.check(res.returncode != 0, f".gitignore must NOT ignore: {rel}")

    # 4. tracked file boundary ------------------------------------------
    tracked = [line for line in git("ls-files", "-z").stdout.split("\0") if line]
    p.check(len(tracked) > 100, "git ls-files returned almost nothing", f"{len(tracked)} files")
    for rel in tracked:
        norm = rel.replace("\\", "/")
        for pattern, kind in FORBIDDEN_TRACKED:
            if pattern.search(norm):
                if kind == "runtime data directory" and norm in DATA_ALLOWLIST:
                    continue
                p.check(False, f"forbidden tracked path ({kind}): {norm}")
                break
        path = ROOT / rel
        try:
            size = path.stat().st_size
        except OSError:
            continue
        if size > MAX_TRACKED_BYTES:
            p.check(False, f"tracked file larger than 2 MB: {norm} ({size} bytes)")

    # 5. tracked text content -------------------------------------------
    for rel in tracked:
        path = ROOT / rel
        if not path.is_file() or not is_text_file(path):
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for pat in CREDENTIAL_PATTERNS:
            hit = pat.search(text)
            if hit:
                p.check(False, f"credential literal in {rel}: {hit.group(0)[:24]}...")
                break
        if not MACHINE_PATH_EXEMPT.search(rel):
            hit = MACHINE_PATH.search(text)
            if hit:
                p.check(False, f"machine absolute path in {rel}: {hit.group(0)}")

    # 6. wiring: package.json test script + CI really runs tests -------
    pkg = ROOT / "frontend/package.json"
    if pkg.is_file():
        p.check('"test"' in pkg.read_text(encoding="utf-8", errors="replace"), "frontend/package.json needs a `test` script")
    workflows = sorted((ROOT / ".github/workflows").glob("*.yml"))
    wf_text = "".join(w.read_text(encoding="utf-8", errors="replace") for w in workflows)
    p.check("pytest" in wf_text, "CI workflows must run backend pytest")
    p.check("npm test" in wf_text or "node --test" in wf_text, "CI workflows must run frontend tests")
    p.check("needs:" in wf_text, "CI docker build must be gated (needs:) on the test job")
    p.check((ROOT / "scripts/bootstrap-dev.ps1").is_file(), "missing scripts/bootstrap-dev.ps1")
    p.check((ROOT / "scripts/bootstrap-dev.sh").is_file(), "missing scripts/bootstrap-dev.sh")
    p.check("core.hooksPath" in ((ROOT / "scripts/bootstrap-dev.ps1").read_text(encoding="utf-8", errors="replace") if (ROOT / "scripts/bootstrap-dev.ps1").is_file() else ""), "bootstrap-dev.ps1 must set core.hooksPath")
    p.check("core.hooksPath" in ((ROOT / "scripts/bootstrap-dev.sh").read_text(encoding="utf-8", errors="replace") if (ROOT / "scripts/bootstrap-dev.sh").is_file() else ""), "bootstrap-dev.sh must set core.hooksPath")

    # 7. advisory -------------------------------------------------------
    hooks_path = git("config", "--get", "core.hooksPath").stdout.strip()
    if hooks_path != ".githooks":
        p.note(f"core.hooksPath is '{hooks_path or '<unset>'}' — run scripts/bootstrap-dev.* to enable the hooks")

    # report -------------------------------------------------------------
    total = p.passed + len(p.failures)
    for line in p.notes:
        print(f"NOTE: {line}")
    if p.failures:
        print("SYNC BOUNDARY CHECKS FAILED:")
        for line in p.failures:
            print(f"  - {line}")
        print(f"({p.passed}/{total} checks passed, {len(p.failures)} failed)")
        return 1
    print(f"SYNC BOUNDARY CHECKS PASSED ({p.passed} checks)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
