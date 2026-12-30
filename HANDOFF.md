# NASPilot 开发交接（HANDOFF）

> 这是新设备 `git clone` 后的**第一条阅读路径**。目标：30 分钟内恢复运行、跑通测试、知道当前做到哪里、能从下一步继续开发。
> 此文件只保存**会变化的状态**；长期不会变的架构、约定和踩坑记录放在 [`docs/DEV_NOTES.md`](docs/DEV_NOTES.md)。

**状态更新时间：** 2026-12-30
**主线分支：** `main`
**最新提交：** `cbbc0f3` — `chore(dev): adopt multi-device sync boundary (hooks, probe, CI gate, docs)`（2026-12-30；上一基线 `dcc261a`）
**同步状态：** 本地 1 ahead / 0 behind（`cbbc0f3` 待推送）；pre-push 会跑 pytest + npm test + 探针，推送后运行 `scripts/handoff-status.ps1` 确认 0/0
**最近验证：** 后端 `pytest backend/tests -q` 116 passed / 3 skipped（43.4s）；前端 `cd frontend; npm test` 24 passed；边界探针 `scripts/check_sync_boundary.py` 59 checks passed；pre-commit 实测拦截 `.env` / 凭据字面量 / 机器绝对路径（exit 1）；本机 Docker 容器 `naspilot` 运行正常（healthy，端口 8082）

---

## 1. 三分钟恢复环境

### 前置工具
- Python **3.11+**（推荐使用项目根目录 `.venv`）
- Node.js **22+**
- Docker Desktop（本地部署与验证）

### Windows（本机当前环境）
在仓库根目录执行：

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
.\.venv\Scripts\Activate.ps1
```

如果 `.venv` 不存在：

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -e ".\backend[dev]"
```

前端依赖：

```powershell
cd frontend
npm install
cd ..
```

### 本地启动（不重建镜像，改代码后热更新验证）
```powershell
# 一次性：构建前端并复制进正在运行的容器（按需）
cd frontend
npm run build
docker cp .\dist\. naspilot:/app/backend/frontend/dist/

# 只重启服务
docker compose -f docker-compose.deploy.yml restart naspilot
```

访问 `http://localhost:8082`（默认 `admin / admin123`，仅限本地开发；生产请改）。

完整环境变量模板见 `.env.example` / `.env.deploy.example`。`.env` 是本地文件，不提交。

### 重要：不需要提交的本地文件
- `.env`、`data/`（数据库 `naspilot.db`、日志、媒体库）
- `.venv/`、`node_modules/`、构建产物
- `_patch_sw.py`、`.patch/`（本地临时补丁工具）

---

## 2. 当前状态

### 产品定位
NASPilot 是面向 NAS / HomeLab 的一站式运维平台：Python FastAPI 后端 + React/Vite 前端 + Docker 镜像；模块包括 Dashboard、任务中心、集成工具、媒体下载中心、英语学习中心、容器管理、日志中心、AI 助手、系统设置。Android App 复用 `/m` PWA。

### 当前已完成（最近主线）
- **认证与前端会话稳定性**：refresh token 轮换 + 失联宽限窗口；前端区分刷新结果，避免误登出；跨标签页互斥；`/auth/me` 恢复策略。
- **PWA / Service Worker**：缓存有界（shell 缓存带构建 ID，数据缓存按用户隔离并有 LRU 上限），登出清理缓存。
- **Cloudflare Pages**：改为 Direct Upload REST API 部署（不依赖 Node/wrangler），支持多入口服务。
- **Rclone 挂载**：容器内挂载；识别 stale FUSE mount 并自动清理；启动自愈 watchdog，配置变更无需重启。
- **Docker 备份**：跳过 rclone/FUSE 挂载与媒体，但保留其他容器数据。
- **媒体下载中心**：订阅/任务/历史、任务暂停/恢复/取消/重试、网络诊断与 Provider 校验、YouTube 旧模块迁移与弃用。
- **英语学习中心**：资源扫描、多维度分类、字幕规范化、生词提取、学习进度、AI 助手、PWA 移动端 `/m`。
- **Docker 构建**：非 root 运行、内置 yt-dlp / ffmpeg / rclone / fuse3、多架构镜像发布。

### 当前已知风险与待办（继续开发前先看）
- [ ] **测试基线**：仓库 `.gitignore` 忽略 `test_*.py`，但 `backend/tests/` 下的 13 个测试文件是已跟踪的；新增测试要显式加入，否则不会被提交。
- [ ] **弱默认密码**：`.env.example`、dev/test compose 仍写有 `admin123`；生产部署请务必替换 `FIRST_ADMIN_PASSWORD`，首次启动会自动生成 `data/secret_key`。
- [ ] **行尾**：仓库文本文件以 CRLF 为主（`frontend/src/App.tsx` 为 LF）；批量编辑脚本必须保留原行尾，避免整文件 diff。
- [x] **本地未跟踪产物**：`.patch/`、`_patch_*.py`、`docker-compose.override.yml*`、`.pytest_cache/`、`.ruff_cache/`、根目录 `node_modules/` 已加入 `.gitignore`。
- [ ] **已泄漏凭据需轮换**：原 `data/scripts/` 的 15 个脚本曾含明文口令 / 飞书 secret / Cloudflare API Token，已 `git rm --cached` 并从 `data/` 忽略，但 **git 历史里仍有**；请轮换这些凭据（Cloudflare Token、飞书 secret、AList/qB 口令）。
- [ ] **多设备边界**：`.githooks/` + `scripts/check_sync_boundary.py` + CI `test` job 已落地；每台新设备要跑一次 `scripts/bootstrap-dev.ps1`/`.sh` 才会设上 `core.hooksPath`。
- [x] **前端测试**：`frontend/package.json` 已有 `test` 脚本（`node --test tests/api-refresh.test.mjs tests/sw-cache.test.mjs`），CI 与 pre-push 都用它。
- [ ] **大文件/大依赖不在 Git**：媒体库、SQLite WAL、镜像和截图不入库；只提交最小源码与文档。

---

## 3. 测试与验证（交接时必须能跑通）

在仓库根目录执行：

```powershell
# 后端：116 passed / 3 skipped（约 43 秒）
.\.venv\Scripts\python.exe -m pytest backend/tests -q

# 前端：24 tests（约 13 秒）
cd frontend; npm test

# 同步边界静态探针（CI 也跑）
.\.venv\Scripts\python.exe scripts/check_sync_boundary.py

# 容器健康检查
docker ps --filter name=naspilot --format "{{.Names}} {{.Status}}"
```

注意：
- 前端不要用 `node --test frontend/tests/`（Node 24 目录形式不可用），逐个列文件。
- 仓库 lint 存在历史基线问题（约 175 项），不要将无关基线变动混入当前改动。
- 完整部署前如果改了前端，需要 `npm run build` 并复制到容器；若只是后端单文件热验证，按需重启容器。

---

## 4. 代码地图（从哪里开始读）

- 后端入口：`backend/app/main.py`；路由聚合：`backend/app/api/v1/router.py`
- 核心：`backend/app/core/`（配置、数据库、依赖、安全、指标、日志）
- 模型：`backend/app/models/`（用户、任务、插件、媒体中心、英语学习、通知、会员）
- 服务：`backend/app/services/`（AI、认证、Docker、任务、会员、英语、媒体中心）
- 插件：`backend/app/plugins/builtin/`（rclone_mount、cf_pages、pt_rss、alist_upload、docker_backup、cloudflare_ddns、log_cleanup、btrfs_cleanup）
- 前端入口：`frontend/src/App.tsx`；PWA：`frontend/src/pwa/`
- 页面：`frontend/src/pages/`（media、english、tasks、system、plugins、notifications 等）
- API 封装：`frontend/src/utils/api.ts`
- 设计文档：`docs/`（`media-download-center.md`、`rclone-mount.md`、`english-learning-center/`）
- 治理要求：`docs/governance/`（改功能前先读）
- 详细踩坑与不变量：`docs/DEV_NOTES.md`
- AI Agent 入口规则：`AGENTS.md` 与 `.github/copilot-instructions.md`

---

## 5. 继续开发前必须知道

### 数据库事务与长任务
- SQLite 使用 WAL，但读写竞争时 `busy_timeout` 不总会生效。
- 读改写单位用 `core.database.begin_write(db)`；长任务（扫描、AI 调用、流式响应）不能一直持有事务。
- 详细规则见 `docs/DEV_NOTES.md`。

### 媒体与存储
- Docker 只挂载 `./data`（容器内 `/app/data`）；媒体位于 `<DATA_DIR>/media`。
- 媒体库体积大且不应进入 Git；本地 `data/` 已忽略。
- Rclone 挂载点是 `/app/data/alist`，依赖 `:rshared` 传播和容器权限（`/dev/fuse`、`SYS_ADMIN`）。

### 认证与前端缓存
- 只在 refresh 明确无效时清理会话；网络错误/5xx 要保留会话并退避重试。
- `/api/*` 默认 `no-store`；Service Worker 只缓存指定课程/课时与 shell，不缓存媒体。

---

## 6. 下一步继续做什么

主线已落地多设备同步边界（`cbbc0f3`）；下一步建议：
0. **轮换已泄漏的凭据**（Cloudflare Token / 飞书 secret / AList 与 qB 口令，见“已知风险”）。
1. 处理上面“已知风险与待办”中与发布相关的项（弱默认密码、交接待办）。
2. 若要新增功能：先读 `docs/governance/`，更新设计/验收后再改代码。
3. 每次开始新工作前：先跑第 3 节测试确认基线；完成后更新本文件顶部的“状态更新时间 / 最新提交 / 最近验证”。

---

## 7. 交接时的最小推送包（保持 Git 小）

只推送：
- 源码与测试（`backend/`、`frontend/src/`、`frontend/tests/`、`backend/tests/`）
- 配置模板与部署文件（`.env.example`、`.env.deploy.example`、`docker-compose*.yml`、`Dockerfile`）
- 文档（`HANDOFF.md`、`docs/DEV_NOTES.md`、`docs/` 下设计文档、`AGENTS.md`、`.github/copilot-instructions.md`）
- 多设备边界（`.gitattributes`、`.githooks/`、`scripts/check_sync_boundary.py`、`scripts/bootstrap-dev.*`、`docs/guides/`）

绝不推送：
- `.env`、`data/`、`logs/`、`*.db*`、`*.media`、`.venv/`、`node_modules/`、`dist/`、`.patch/`、`_patch_sw.py`、截图/大图/构建产物
- `data/scripts/`（含明文口令的运维脚本；只留本机）

每次提交后可用 `scripts/handoff-status.ps1` 检查“实时状态”和“应忽略文件是否误入暂存区”；边界静态复检用 `.venv\Scripts\python.exe scripts/check_sync_boundary.py`。

---

## 8. 更新本文件的规则

每次重要会话结束时，更新顶部的：
- 状态更新时间
- 最新提交
- 同步状态
- 最近验证结果
- 当前已完成 / 已知风险 / 下一步

只写**状态**，不要把长期知识写进本文件；长期知识放 `docs/DEV_NOTES.md`。
