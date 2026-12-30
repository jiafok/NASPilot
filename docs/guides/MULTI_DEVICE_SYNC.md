# NASPilot 多设备同步边界（MULTI_DEVICE_SYNC）

> 配套方案：[MULTI_DEVICE_AI_DEV_SCHEME.md](MULTI_DEVICE_AI_DEV_SCHEME.md)（通用做法，已整份复制进本仓库）。
> 本文只写 **NASPilot 自己** 的边界：哪些进 git、哪些留本机、哪些换机要人工带、怎么验证规则真的生效。

---

## 0. 一句话

GitHub 是唯一代码中心；能从干净 clone 重建的进 git，不能的留本机；边界由 `.githooks` + `scripts/check_sync_boundary.py` + CI 强制执行，不只写在文档里。

---

## 1. 进 git（可从干净 clone 重建）

| 类别 | 路径 |
|---|---|
| 后端源码 | `backend/app/**`、`backend/tests/**`（13 个测试） |
| 前端源码与测试 | `frontend/src/**`、`frontend/tests/**`、`frontend/public/**` |
| 部署定义 | `Dockerfile`、`.dockerignore`、`docker-compose*.yml`、`.github/workflows/**` |
| 锁文件 | `frontend/package-lock.json`、`backend/requirements.lock.txt` |
| 配置模板 | `.env.example`、`.env.deploy.example`（**只有模板**） |
| 文档 | `docs/**`、`HANDOFF.md`、`AGENTS.md`、`.github/copilot-instructions.md`、根目录 `*_REPORT/PLAN/AUDIT.md` |
| 边界工具 | `.gitignore`、`.gitattributes`、`.githooks/**`、`scripts/**` |
| Android 外壳 | `frontend/android/**`（除构建产物） |

## 2. 留本机（可再生 → 不同步）

| 类别 | 例子 | 原因 |
|---|---|---|
| 数据库/密钥 | `data/naspilot.db*`、`data/secret_key` | 含本地账号与加密凭据；每台设备各自演化 |
| 运行日志 | `logs/`、`backend/logs/`、`data/logs/` | 可再生 |
| 媒体库 | `data/media/**`（本机 ~18 GB） | 体积大、可重新下载 |
| 本机配置 | `.env`、`.env.*`（除两个模板） | 含本机端口/路径 |
| 容器配置 | `data/rclone/rclone.conf`、`data/rclone/cache` | 含 rclone obscure 后的口令；换机重新配 |
| 依赖 | `.venv/`、`node_modules/`、`frontend/node_modules/` | 平台相关、体积大 |
| 构建产物 | `frontend/dist/`、`dist/`、`build/`、`*.egg-info/` | 可重建 |
| 缓存/临时 | `__pycache__/`、`.pytest_cache/`、`.ruff_cache/`、`frontend/.tmp-tests/` | 单机有效 |
| 本地补丁 | `.patch/`、`_patch_*.py`、`fix_*.py`、`run_backup.py`、`check_*.py`、根目录 `test_*.py` | 临时脚本 |
| 覆盖文件 | `docker-compose.override.yml*` | 含本机路径 |

> `data/` 整个目录都被忽略。原 `data/scripts/` 的 15 个运维脚本（含明文口令与 Cloudflare API Token）**已从 git 移除**，只保留在本地磁盘；它们不再被任何代码引用（`/scripts` 是容器挂载点 `./scripts:/scripts:ro`，不是 `data/scripts`）。

## 3. 不同步，但换机要人工带

| 内容 | 规则 |
|---|---|
| `data/naspilot.db` + `data/secret_key` | **必须成对**；缺 `secret_key` 则已加密的凭据全部无法解密 |
| 登录账号 | 不需迁移：新库首次启动按 `FIRST_ADMIN_PASSWORD` 建管理员 |
| rclone 挂载配置 | 不拷，换机在 UI 里重新配置（或同时带 `data/rclone/rclone.conf`） |
| OAuth / 第三方凭据 | 不拷，新机重新授权 |

## 4. 同步边界之外的 NASPilot 约定

| 约定 | 原因 |
|---|---|
| **验证功能不 build 镜像**：改源码 → `docker cp` / 重启容器 | 用户明确要求：只在明确要求出包时才 build |
| 前端改动验证：`cd frontend; npm run build; docker cp .\dist\. naspilot:/app/backend/frontend/dist/` | 应用从 `/app/backend/frontend/dist` 读静态文件 |
| 行尾：多数 CRLF，`frontend/src/App.tsx` LF；**不要用 `text=auto eol=lf`** | `.gitattributes` 用 `* -text` 冻结，避免 200+ 文件重排 |
| 前端测试必须逐个列文件：`npm test` = `node --test tests/api-refresh.test.mjs tests/sw-cache.test.mjs` | Node 24 上目录形式不可用 |
| 后端测试：`.venv/Scripts/python.exe -m pytest backend/tests -q`（baseline 116 passed / 3 skipped） | editable 安装提供 `app` 包路径 |
| 新增后端测试**必须**提交：`backend/tests/**` 不再被 `.gitignore` 忽略 | 规则已收窄为根目录 `/test_*.py` |
| 不提交 `data/` 下的任何东西，哪怕看起来像脚本 | 含明文口令（曾真实发生） |
| push `main` 会构建并推送 GHCR `latest`（amd64+arm64） | CI 已加 `test` job 并让 `docker` job `needs: test` |

## 5. 自动化三层（规则不是建议）

| 层 | 位置 | 触发 | 拦什么 |
|---|---|---|---|
| 1 | `.gitignore` | `git add` | 默认忽略（`-f` 可绕过，所以不够） |
| 2 | `.githooks/pre-commit` | 每次 commit | 禁止路径 / 凭据字面量 / 源码新增机器绝对路径 |
| 3 | `.githooks/pre-push` | 每次 push | 后端 pytest + 前端 npm test + 边界探针 |
| 4 | `scripts/check_sync_boundary.py` | 手动 + CI | 已跟踪文件静态复检（40+ 项断言） |
| 5 | `.github/workflows/docker-publish.yml` | push / PR / tag | `test` job 跑 pytest + 探针 + npm test；`docker` job `needs: test` |
| 6 | `scripts/bootstrap-dev.{ps1,sh}` | 新设备首次 | 设 `core.hooksPath` + 建 venv + 装依赖 + 跑测试 |

钩子安装（每台设备一次）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bootstrap-dev.ps1
```

```sh
sh scripts/bootstrap-dev.sh
```

跳过开关（需在提交/推送信息里写明理由）：`NASPILOT_SKIP_PRECOMMIT=1`、`NASPILOT_SKIP_PREPUSH=1`。

## 6. 换机流程

```powershell
git clone <repo-url> NASPilot; cd NASPilot
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bootstrap-dev.ps1
.\.venv\Scripts\python.exe scripts\check_sync_boundary.py      # SYNC BOUNDARY CHECKS PASSED
```

```sh
git clone <repo-url> NASPilot; cd NASPilot
sh scripts/bootstrap-dev.sh
.venv/bin/python scripts/check_sync_boundary.py
```

**不做的事**：不拷 `data/`（除非成对带 DB + `secret_key`；媒体库不拷）、不 `docker build`（验证用挂载/`docker cp`）、不 `git push --force`、不 `git reset --hard`、不 `git checkout -- .`。

## 7. 怎么确认规则真的生效

| 要验证 | 命令 | 期望 |
|---|---|---|
| 边界规则 | `.venv\Scripts\python.exe scripts/check_sync_boundary.py` | `SYNC BOUNDARY CHECKS PASSED (N checks)` |
| hook 真会拦 | `echo x > .env.probe; git add -f .env.probe; git commit -m probe` | exit 1，打印拒绝，`.env.probe` 被拒 |
| hook 不误拦 | 改一行文档 → `git commit` | exit 0 |
| 新测试不再被忽略 | `git check-ignore backend/tests/test_new.py` | 无输出（未被忽略） |
| 推送同步 | `git rev-list --left-right --count HEAD...origin/main` | `0 0` |
| CI 真跑测试 | Actions 日志出现 `pytest backend/tests -q` 与 `npm test` | 出现 |
