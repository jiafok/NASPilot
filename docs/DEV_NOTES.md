# NASPilot 开发知识库（DEV_NOTES）

> 长期不变量、架构约定、踩坑记录。这里的内容不会因一次会话变化而失效；**当前进度/状态请看 [`HANDOFF.md`](../HANDOFF.md)**。

---

## 1. 仓库结构与运行形态

- Monorepo：`backend/`（Python 3.11+ / FastAPI / SQLAlchemy async / APScheduler）+ `frontend/`（React 18 / Vite / TypeScript，PWA `/m`，Capacitor Android）。
- 本地虚拟环境：仓库根 `.venv`；项目以 editable 安装 `backend`（`pip install -e ".\backend[dev]"`）。
- Docker：`Dockerfile` 多阶段构建（前端构建 → Python 依赖 → 静态 ffmpeg/rclone → 运行阶段），运行端口 8082；入口 `uvicorn app.main:app`，工作目录 `/app`。
- Compose：
  - `docker-compose.yml`：NAS 版，`network_mode: host`，拉取 `ghcr.io/jiafok/naspilot:latest`。
  - `docker-compose.deploy.yml`：从源码构建，映射 `${NASPILOT_PORT:-8082}:8082`。
  - `docker-compose.dev.yml` / `docker-compose.test.yml`：本地开发/测试。
- 镜像 CI：`.github/workflows/docker-publish.yml`（push 到 `main`/`v*` 构建并推 GHCR，amd64+arm64）。

## 2. 后端入口与路由

- `backend/app/main.py`：应用入口；直接注册 `/api/health` 等健康检查；静态资源 `/assets`；`sw.js` 与 `manifest.webmanifest` 以正确 MIME 优先返回；其余 SPA 回退。
- `/api/v1/*` 路由聚合在 `backend/app/api/v1/router.py`（auth/membership/users/tasks/plugins/notifications/system/ws/ai/files/observability/media/english）。
- 兼容别名：`/api/media/*`、`/api/english/*` 直接挂载（部分客户端使用）。
- 权限：`/m` 为学习者客户端；运营/管理接口要求管理员（`require_admin`）；管理 WebSocket 需活跃管理员；English 管理接口使用 `AdminUser`。
- 注册接口强制普通账号（`is_admin=False`）；邀请码注册逻辑在 `services/invitation_service.py`。

## 3. 数据库、事务与并发（重要）

- SQLite + `aiosqlite`，WAL + `busy_timeout=15000`。但 **WAL 下读后写升级事务冲突时 `busy_timeout` 可能立即返回 `database is locked`**。
- 不要给所有事务加 `BEGIN IMMEDIATE`：FastAPI `yield` 依赖在响应体结束后才关闭，长连接（媒体流 Range 请求）会长期持有写锁。
- 正确做法：引擎保持 deferred；读改写单元调用 `core.database.begin_write(db)`（先 `commit()` 再 `BEGIN IMMEDIATE`）。
- 长操作先释放事务：流式处理器在返回前 `await db.rollback()`；AI 调用前 `await db.commit()`。
- 典型诊断：失败请求延迟刚好 15.04s → 写锁被持有，不是慢查询。
- `VACUUM` 使用独立 `isolation_level="AUTOCOMMIT"` 的临时引擎。
- 回滚会让整个 Session 进入 `PendingRollbackError`；捕获 `OperationalError` 后回滚并尽早返回，不要继续复用 Session。
- CPU 密集工作（如生词提取）用 `asyncio.to_thread`，并在计算前提交事务，避免阻塞事件循环。

## 4. 认证与前端会话

- 刷新令牌表 `refresh_tokens`，数据库只保存 SHA-256；每次使用轮换；重放会撤销用户全部会话。
- 失联宽限：`REFRESH_REUSE_GRACE_SECONDS=60`、`REFRESH_GRACE_MAX_PER_HOUR=5`；相关列 `replaced_by_id`、`grace_used_at`（可空增量）。
- 登出沿 `replaced_by_id` 链向前撤销整条令牌链。
- 前端 `frontend/src/utils/api.ts`：区分刷新结果 `ok|transient|invalid|none`；只有 `invalid` 才 `clearSession()`；刷新用独立裸 axios（不递归）并设超时；跨标签页通过 `navigator.locks` + `localStorage` 租约互斥；瞬态错误指数退避 2s→30s。
- `/auth/login|register|sms-code|refresh|logout` 绕过全局 401 刷新路径。
- `useAuth` 恢复会话时：401/403 处理会话；网络/5xx 保留缓存用户并重试，不误登出。
- 后端对未自行设置缓存头的 `/api/*` 响应默认 `Cache-Control: no-store, private`；媒体/封面保留自己的缓存头。

## 5. PWA / Service Worker

- PWA 在 `/m`（`frontend/src/pwa/MobileApp.tsx`），手机访问 `/english` 自动跳转 `/m`（`?desktop=1` 绕过）。
- `frontend/public/manifest.webmanifest`、`sw.js`、图标；根静态文件必须使用正确 MIME，不能落到 SPA 回退。
- Shell 缓存名包含构建 ID（vite `define` 的 `__APP_BUILD__`，以 `/sw.js?v=` 传入），激活时清理旧 `naspilot-shell-*`。
- 数据缓存按用户隔离（`naspilot-data-u<id>`），LRU 上限 200 条 / 20MB / 单条 2MB；只缓存 `english/transcript/{id}` 与 `english/lesson/{id}`，不缓存会随参数爆炸的列表接口。
- 作用域保存在 `naspilot-meta`；登出清理 `naspilot-data-*` 与 `naspilot-meta`，不动其他应用缓存。
- `cache.put()` 会忽略 `no-store`，所以后端 `no-store` 不破坏 SW 缓存。
- 媒体播放文件是 AV1+Opus / h264+Opus；iOS Safari 不能解码 MP4 内 Opus，播放器会检测并提示；根治需要入库时转码 H.264/AAC。

## 6. 媒体下载中心

- 路由 `/api/v1/media/*`（别名 `/api/media/*`）；UI `/media/*`；代码 `backend/app/services/media_center/`。
- 表：`media_subscriptions`、`media_download_history`（唯一 `(provider, media_id)`）、`media_download_tasks`。
- Provider：youtube、bilibili、podcast、soundcloud、vimeo、twitch、x、custom，预留 ximalaya/xiaoyuzhou。
- 任务控制：`POST /media/tasks/{id}/{pause|resume|cancel|retry}`；pause = 终止 + `--continue` 续传。
- 目录：`<数据目录>/media/Video` 与 `.../Audio`（大写 Media；旧 youtube 模块使用小写路径已弃用）。
- 调度：`youtube-sync` 旧任务已不再注册；媒体中心任务由 `services/media_center/scheduler.py` 管理；订阅可 manual/hourly/every_6h/every_12h/daily/cron。
- 网络策略按订阅：system/direct/http/socks5/docker_vpn；诊断 `GET /api/media/network-test?provider=|subscription_id=`；`network_hint(text, provider)` 不张冠李戴。
- 旧 YouTube 模块：`/media/youtube` 重定向到订阅页；启动时 `migrate_legacy_youtube()` 幂等迁移并禁用旧记录。
- 容器内 ffmpeg/yt-dlp 自动安装需要网络，重建容器后需重新安装（启动后后台进行）；`/health/media` 可能短暂报错。

## 7. 英语学习中心

- 路由 `/api/v1/english/*`（别名 `/api/english/*`）；UI `/english`；代码 `backend/app/services/english/`。
- 根目录默认就是媒体库根（`ENGLISH_ROOT` 空 → 媒体 root）；约定 `media/Video|Audio/<provider>/<channel>/…` → channel=provider, course=channel（去掉开头 Video/Audio）。
- 表：`courses/lessons/transcripts/vocabulary/user_progress/favorites/bookmarks/learning_statistics/word_lookups`。
- 扫描器 `scanner.py`：`_SCAN_LOCK` 保证手动与 watcher 不并发；队列完成后调用 `watcher.request_scan("download")`；`ENGLISH_AUTO_SCAN_SECONDS` 默认 60，0 关闭。
- 增量：`_is_unchanged()` 必须在 `_upsert_lesson()` 之前；`TAXONOMY_VERSION` 变化会触发重新分类。长任务每课/每课程提交事务。
- `published_at` 陷阱：SQLite 读回 naive datetime，比较前必须 `.replace(tzinfo=timezone.utc)`，否则增量扫描永不跳过。
- 字幕绑定要去除下载器语言标签（如 `<name>.en.srt`）；无字幕时用 `ffprobe` 取时长。
- 流接口接受 `?token=`（视频/音频标签无法带 Authorization）；`/api/media/{int}` 别名必须在媒体中心路由之后注册。
- 自动字幕规范化顺序：去空短噪声 → 去重复前缀 → 在 `>>` 分说话人 → 合并句子 → 去逐字重复；结果带 `spk`（A/B）。
- 生词提取不是纯词频：停用表 + 常用词表 + 不规则动词/词干后，按文档频率 > 0.10 过滤并稀有度加权。
- 分类 `taxonomy.py`：每文件自带 level/topics/skills/format/features；课程聚合；对话 vs 独白权重不同；关键词匹配用词边界+词形，避免 `in` 命中 `daily`。
- 过滤 JSON 列不要用 LIKE（序列化为 `\uXXXX`）；用 SQLite `json_each`。
- 前端 antd `Select` 在自动化浏览器不好点击；用接口验证过滤。

## 8. 插件系统

- 基类 `PluginBase`；内置插件在 `backend/app/plugins/builtin/`：alist_upload、btrfs_cleanup、cf_pages、cf_pages_access、cloudflare_ddns、docker_backup、log_cleanup、pt_rss、rclone_mount。
- `POST /plugins/{id}/run` 接受可选 JSON body，作为 `**kwargs` 透传；否则默认只执行插件默认动作。
- 启动钩子：`registry.run_startup_hooks()` 由 `lifespan` 后台触发；只有已存在启用插件实例时才会执行对应 `on_startup()`。

### Rclone 挂载
- 必须在容器内挂载（不接受宿主机挂载）；镜像已含 rclone + fuse3 + util-linux。
- 挂载点必须在 `DATA_DIR` 下（`/app/data/alist`），否则随容器消失且宿主看不到；`_preflight()` 会拒绝。
- Compose 需要 `/dev/fuse`、`cap_add: SYS_ADMIN`、`security_opt: apparmor:unconfined`，数据卷 `:rshared`（宿主机层需 make-shared）。
- 配置写入 `<DATA_DIR>/rclone/rclone.conf`（webdav `<alist>/dav`）和 cache；备份 `data/` 即可迁移。
- stale FUSE mount 是头号故障：`/proc/mounts` 有记录但 `stat` 不可用（`ENOTCONN`）；状态机 `mounted|stale|unmounted`；`_force_unmount()` 用 `fusermount3 -uz` + `umount -l` 并复查。
- 自动修复 watchdog：`_self_heal_loop()` 从 `on_startup()` 和 `lifespan` 幂等启动，先睡后检查，每轮从 DB 读配置，失败指数退避到 15 分钟；`autoheal_seconds` 默认 60，0 关闭。
- 宿主机兜底：`sudo umount -l <data>/alist` 或 `docker compose up -d --force-recreate`。

### Cloudflare Pages
- 采用 Direct Upload REST API（镜像内无 Node/wrangler）。
- 流程：GET project（404 创建）→ POST `/upload-token`（JWT）→ POST `/pages/assets/check-missing` → base64 上传 `<40MiB` 批次 → upsert-hashes → POST `/deployments`。
- manifest 哈希仅客户端去重，可用 MD5（不必 xxhash64）。

### Docker 备份
- 遍历时用 `os.path.ismount()` 跳过 rclone/FUSE 挂载；媒体目录名在任意深度都排除；遵守 `max_app_size_gb` 与 `exclude_paths`（默认排除 `naspilot/data/alist`）。
- 只跳过挂载和媒体，不跳过其他容器的数据。

## 9. AI / 设置

- `services/ai_service.py` 单一 OpenAI 兼容客户端，从设置读 `AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL`。
- 设置值可能被前端写成字面量 `"undefined"`/`null`/`nan`/`false`/`0`；`_clean()` 会视为空，base_url 缺协议时回退，避免“已配置但每次调用失败”。
- `POST /english/word` 查词顺序：缓存表 `word_lookups` → 课程生词表 → AI 严格 JSON → 内置微型词典；未配置 AI 时 503，完全未知才 404。

## 10. 前端与静态资源

- `frontend/src/utils/api.ts` 是 API 封装；`serverAddress.ts` 处理 Web / Capacitor 地址（Android 首次启动配置 NAS 地址，保存 Capacitor Preferences）。
- `frontend/vite.config.ts`：端口 5173、preview 4173，代理 `/api` 到 `localhost:8082`；`__APP_BUILD__` 用于 SW 版本。
- 静态文件 MIME 陷阱：`/sw.js`、`/manifest.webmanifest` 必须由 `main.py` 显式正确类型返回。
- Android：`npm run cap:sync:android` / `cap:open:android` / `cap:run:android`。
- 本地验证前端可 `npm run build` 后 `docker cp .\dist\. naspilot:/app/backend/frontend/dist/`。

## 11. 行尾、补丁与工具经验

- 仓库混合行尾：多数后端/根文件 CRLF；`frontend/src/App.tsx` LF。改文件时保留原行尾，`git diff --stat` 不应出现整文件重写。
- PowerShell 多行内联脚本容易截断；复杂逻辑写成 `.ps1` 文件执行。
- `docker exec` 里嵌 heredoc 遇到中文/花括号易坏；把脚本写到文件 → `docker cp` → 执行；或 base64 编码通过 `python -c` 执行。
- 交互式编辑工具在大文件上偶尔静默截断或误替换；大改动用带唯一锚点断言的补丁脚本，改完必须 `py_compile` + `git diff` 检查增删行数。
- 不要链式“移动后递归删除”；Windows `Remove-Item -Recurse` 会带默认确认。

## 12. 测试与质量基线

- 后端测试：`.venv\Scripts\python.exe -m pytest backend/tests -q`（仓库根目录即可，editable 安装已生效）。
- 前端测试：`node --test frontend/tests/api-refresh.test.mjs frontend/tests/sw-cache.test.mjs`；Node 24 不要用目录形式。
- `frontend/tests/_build-auth-modules.mjs`：把 `src/utils/auth.ts`、`src/utils/api.ts` 转译为 CommonJS 到 `.tmp-tests` 供 node:test 加载；并 stub `serverAddress`。
- `.gitignore` 忽略 `test_*.py`；但 `backend/tests` 下已有文件已被跟踪。新增后端测试必须显式 `git add -f` 或先调整 ignore 规则。
- 仓库 lint 有历史基线问题，不要追无关告警。

## 13. 多设备同步与提交门禁

- 边界文档：`docs/guides/MULTI_DEVICE_SYNC.md`；通用方案：`docs/guides/MULTI_DEVICE_AI_DEV_SCHEME.md`。
- 三层强制：`.gitignore` → `.githooks/pre-commit`（禁止路径 / 凭据字面量 / 机器绝对路径）→ `.githooks/pre-push`（pytest + `npm test` + 探针）→ CI `test` job（`docker` job `needs: test`）。静态复检：`scripts/check_sync_boundary.py`。
- `.gitattributes` 用 `* -text` 冻结行尾（221 CRLF / 56 LF），**不要**改 `text=auto eol=lf`；`.githooks/*` 与 `*.sh` 强制 LF（否则 `bad interpreter`）。
- `^[+]` 不是 `^\+`：GNU grep 下 `^\+` 只匹配 `+++ b/...` 头，会静默让凭据/路径规则失效。
- `.gitignore` 的 `test_*.py` 已收窄为根目录 `/test_*.py`；`backend/tests/**` 新测试不再需要 `-f`。
- `data/` 全目录忽略；原 `data/scripts/` 已移出索引（含明文口令，历史仍在 → 凭据需轮换）。
- 行尾规则：`.ps1`/`.py`/`.md` 等保持 CRLF，`.sh`/`.githooks/*`/`.gitattributes` 为 LF；改完用 `git diff --numstat --ignore-cr-at-eol` 复核。
- 前端 mock 依赖：`npm test` 需 `frontend/node_modules`（`typescript` 用于转译 `auth.ts`/`api.ts`）；`sw-cache.test.mjs` 只依赖 Node 内置。
