# NASPilot Copilot Instructions

在为本仓库做任何修改前：
1. 阅读 `HANDOFF.md`（当前状态）与 `docs/DEV_NOTES.md`（长期知识/踩坑）。
2. 改动功能/页面/导航前阅读 `docs/governance/`。
3. 遵守 `AGENTS.md` 中的项目约定。

关键约束：
- 绝不提交 `.env`、`data/`、`logs/`、密钥、数据库、媒体、构建产物。
- 保持行尾不变（多数 CRLF，`frontend/src/App.tsx` LF）。
- 后端 SQLite：读改写用 `core.database.begin_write(db)`；长任务/流式/AI 调用前释放事务；不要给所有事务加 `BEGIN IMMEDIATE`。
- 前端刷新：只在明确 invalid 时清理会话，网络/5xx 保留会话并退避。
- 测试：`pytest backend/tests -q`（116 pass / 3 skip）；`node --test frontend/tests/api-refresh.test.mjs frontend/tests/sw-cache.test.mjs`（24 pass）。不要用前端测试目录形式。
- 完成工作后更新 `HANDOFF.md` 的状态区（时间、提交、同步、验证、下一步）。
- 多设备边界：`docs/guides/MULTI_DEVICE_SYNC.md`；禁止 `git push --force` / `git reset --hard` / `git restore .`；用 `git pull --ff-only`。
- 前端口径 `cd frontend; npm test`；边界探针 `.venv\Scripts\python.exe scripts/check_sync_boundary.py`。
