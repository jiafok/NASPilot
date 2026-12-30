# NASPilot — AI Agent 入口说明

本文件用于让 AI 编程助手在打开仓库后快速恢复上下文并遵守项目规则。人类开发者请先看 [`HANDOFF.md`](HANDOFF.md)。

## 开始之前先读
1. `HANDOFF.md` — 当前状态、验证命令、环境恢复、下一步。
2. `docs/DEV_NOTES.md` — 长期不变量、架构约定、踩坑记录。
3. 改动功能前阅读 `docs/governance/` 下的治理文档（developer/architect/reviewer 等）。

## 项目速览
- NASPilot：面向 NAS / HomeLab 的运维平台，FastAPI 后端（`backend/app`）+ React/Vite/TypeScript 前端（`frontend/src`）+ Docker。
- 核心入口：`backend/app/main.py`，路由聚合 `backend/app/api/v1/router.py`。
- 插件：`backend/app/plugins/builtin/`（rclone_mount、cf_pages、docker_backup、cloudflare_ddns 等）。
- 媒体下载中心与英语学习中心：`backend/app/services/media_center/`、`backend/app/services/english/`。
- 前端 PWA `/m`：`frontend/src/pwa/`。

## 开发约定（必读）
- 保持三一致：产品定位、架构边界、术语语义一致（见 `docs/governance/`）。
- 不未经批准新增页面/导航/功能；小范围改动也要可追溯，写清影响文件、验证、回滚。
- 不准提交密钥或运行时数据：`.env`、`data/`（数据库/日志/媒体）、`logs/`、`.venv/`、`node_modules/`、`dist/`、构建产物。
- 不提交大媒体、截图、缓存、本地补丁产物。
- 行尾保持原样：多数文件 CRLF，`frontend/src/App.tsx` LF；避免整文件重写 diff。
- 后端注意 SQLite 事务（详见 `docs/DEV_NOTES.md` 第 3 节）：不要长时间持有事务；读改写用 `begin_write`。
- 前端认证只对 `invalid` 刷新结果清理会话，网络/5xx 保留会话并退避。
- 新增测试必须显式加入 Git（注意 `.gitignore` 的 `test_*.py` 规则）。

## 验证命令
```powershell
.\.venv\Scripts\python.exe -m pytest backend/tests -q
node --test frontend/tests/api-refresh.test.mjs frontend/tests/sw-cache.test.mjs
docker ps --filter name=naspilot --format "{{.Names}} {{.Status}}"
```
改前端后如需在运行中的容器验证：`cd frontend; npm run build; docker cp .\dist\. naspilot:/app/backend/frontend/dist/`。

## 交接更新
完成工作或中断会话前，更新 `HANDOFF.md` 顶部的状态时间、最新提交、同步状态、最近验证结果，以及“已完成/风险/下一步”；长期知识写进 `docs/DEV_NOTES.md`，不要写进 `HANDOFF.md`。

## 多设备 / 同步边界（强制）
- 同步边界与换机流程：`docs/guides/MULTI_DEVICE_SYNC.md`；通用方案：`docs/guides/MULTI_DEVICE_AI_DEV_SCHEME.md`。
- 边界由机器强制：`.githooks/pre-commit`（禁止路径 / 凭据字面量 / 机器绝对路径）、`.githooks/pre-push`（pytest + npm test + 探针）、`scripts/check_sync_boundary.py`（CI 也跑）。先在每台设备跑一次 `scripts/bootstrap-dev.ps1`（或 `.sh`）设 `core.hooksPath`。
- Git 安全规则（AI 不得自行决定）：禁止 `git push --force` / `--force-with-lease`、`git reset --hard`、`git checkout -- .` / `git restore .`、允许分叉的 `git pull`；用 `git pull --ff-only`；push 被拒先停下报告。
- 前端口径：`npm test`（显式列两个 `.mjs`）；后端：`.venv\Scripts\python.exe -m pytest backend/tests -q`。
- 验证功能不 build 镜像（改源码 → `docker cp` / 重启容器）；只有用户明确要求出包才 build。
- `data/` 全目录不入 git（含数据库、`secret_key`、媒体、日志、原 `data/scripts`）；`backend/tests/test_*.py` 正常提交（ignore 规则只匹配根目录）。
