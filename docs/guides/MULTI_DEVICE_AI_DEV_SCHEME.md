# 多设备 AI 开发方案（可移植版）

> **用途**：任何项目在「两台以上设备轮流开发 + AI 辅助编码」时的标准方案。
> 本文是从另一项目整份复制过来的通用方案，只把「本项目落地清单」一节换成了 NASPilot 的值。
> NASPilot 的具体边界见 [MULTI_DEVICE_SYNC.md](MULTI_DEVICE_SYNC.md)。
>
> 版本：2026-12-25 · 来源：Workspace Portal 实测；2026-12-30 落入 NASPilot 并改写第 11 节

---

## 0. 一句话

**GitHub 是唯一代码中心；可从这里复现的进 git，不能的留本机；规则要能被机器强制执行，而不只是写在文档里。**

---

## 1. 五条设计原则（都有事故依据）

| # | 原则 | 为什么（真实事故） |
|---|---|---|
| 1 | **单一代码中心** | 不要用 OneDrive / Synology Drive 同步「正在用的 git 工作目录」，会产生双写与冲突 |
| 2 | **可再生 → 不同步** | 数据库、密钥、日志、构建产物每台设备各自生成；把它们带过去会泄漏凭据并制造冲突 |
| 3 | **规则必须可执行** | 仅写在 `AGENTS.md` 的规则，AI 可能不照做。真实例子：本仓库曾把含开发机绝对路径的 `build-report.json` 提交；`.gitignore` 被 `git add -f` 绕过 |
| 4 | **AI 上下文要进仓库** | AI 的本地记忆在 `%APPDATA%`（每台机器独立），新设备拿不到。状态必须写进文件并提交 |
| 5 | **交接要显式** | 「代码同步」≠「另一台设备知道做到哪一步」。必须有 `AI_HANDOFF` / `PROJECT_STATE` 一类的文件，每次提交更新 |

---

## 2. 仓库结构（新项目照抄最小集）

```
MyProject/
├── AGENTS.md                  # AI 规则：硬规则 + Git 安全规则 + 工作流
├── PROJECT_STATE.md           # 单一事实来源：范围/版本/在飞工作/已知偏差/自检清单
├── docs/guides/
│   ├── MULTI_DEVICE_SYNC.md   # 本项目的同步边界（哪些带、哪些不带）
│   └── ...                    # 可复用方案本身（本文件）放这里
├── scripts/
│   ├── bootstrap-dev.ps1      # Windows 一键引导
│   └── bootstrap-dev.sh       # Linux/macOS/NAS 一键引导
├── .githooks/
│   ├── pre-commit             # 强制：禁止路径 / 凭据字面量 / 机器绝对路径
│   └── pre-push               # 强制：推送前跑测试（可跳过开关）
├── .gitattributes             # * -text（冻结行尾，避免幻影 diff）
├── .gitignore                 # 可再生文件全部忽略（含 .env.* 所有变体）
├── .env.example               # 环境变量模板（可提交）
├── backend/scripts/
│   └── check_sync_boundary.py # 静态复检（CI 门禁用）
└── .github/workflows/         # CI：审计 + 测试
```

---

## 3. 同步边界（照抄这张表，再按项目调整）

### 3.1 进 git（可从这里复现）

源码、测试、校验探针、文档、构建/部署定义、锁文件（`package-lock.json` /
`requirements.lock`）、发布元数据（`version.json` + `latest.json`，**必须一起改**）、
随包种子数据、边界工具本身（`.gitignore`/`.gitattributes`/`.githooks/`/`*.example`）。

### 3.2 留本机（可再生 → 不同步）

| 类别 | 例子 | 原因 |
|---|---|---|
| 数据库/密钥 | `*.db*`、`.secret_key`、`.tokens.enc`、`oauth_config.json` | 含加密凭据；每台设备各自演化 |
| 明文口令 | `.initial_credentials.txt` | 首次启动随机生成 |
| 本机配置 | `.env`（**所有变体**）、`docker-compose.override.yml*` | 含本机路径 |
| 私钥 | `.integrity_key.pem` 等发布签名私钥 | 泄漏即可伪造发布 |
| 构建产物 | `dist-debug/`、`build/`、`*.c`、`*.pyd`、`*.so`、`*.zip` | 且会遮蔽同名源码（Python 扩展优先于 `.py`） |
| 依赖/缓存 | `.venv/`、`node_modules/`、`__pycache__/` | 体积大且平台相关 |
| 运行态锁/水位 | `*.lock`、`.sqlite-locks/`、`*.last` 扫描标记 | 只在单机有意义 |

### 3.3 不同步但换机要人工带

| 内容 | 规则 |
|---|---|
| 数据库 + 加密密钥 | **必须成对**；缺密钥则已加密凭据全部无法解密 |
| 设备上的 OAuth/CLI 凭据目录 | **不要拷**，在新机重新授权（凭据由本机绑定/加密） |
| 签名私钥 | 只留在出包机，不传不提交 |

### 3.4 判断标准的单一问题

> **它能不能从干净 clone 重建？** 能 → 进 git；不能 → 留本机，另走「要带」清单。

---

## 4. 自动化（这是方案的核心，不是附录）

| 层 | 东西 | 触发 | 拦什么 |
|---|---|---|---|
| 1 | `.gitignore` | `git add` | 默认忽略（`-f` 可绕过，所以不够） |
| 2 | **`.githooks/pre-commit`** | 每次 commit | ①禁止路径 ②凭据形态 ③源码新增机器绝对路径 |
| 3 | **`.githooks/pre-push`** | 每次 push | 跑测试；内存紧张可 `WP_SKIP_PREPUSH=1` |
| 4 | `check_sync_boundary.py` | 手动 + CI | 已跟踪文件的静态复检（13+ 项断言） |
| 5 | CI | push / PR / tag | 发布审计 + 测试（**必须真的跑测试**） |
| 6 | `bootstrap-dev.*` | 新设备首次 | 设 `core.hooksPath`，装依赖 |

### 4.1 为什么 hook 必须存在

`.gitignore` 是建议不是强制。绕过它的情况在真实项目里反复出现：

- `git add -f`（强制加）
- 编辑器 / IDE 的「stage all」
- 工具（生成器、打包器）写出文件后接 `git add -A`

**实测事故**：本仓库的 `data/fae/build-report.json` 曾被提交，内含
`C:\Users\1\...` 绝对路径；`.case-notification-scan.last` 反复以 `??` 冒出来。
加 hook 后，三类违规都由「真实 `git commit`」验证被拒（exit 1）。

### 4.2 hook 的三条规则与两个实测坑

**规则**：
1. 禁止路径（运行时产物、`.env*`、私钥、override）
2. 凭据形态字面量（PEM 私钥头、GitHub/Slack/AWS key 形态等）
3. 可执行源码新增机器绝对路径（`C:\Users\<name>`、`/home/<name>/`、`/Users/<name>/`）
   - **豁免** `docs/`、`*.md`、`*.bat`、`*.cmd`（历史记录会写路径）
   - 正确做法：`Path(__file__)` / `Path.home()` / 环境变量

**坑 1（GNU grep）**：`grep -E '^\+'` 只匹配 `+++ b/...` 头部，会**静默让规则 2、3 失效**。
必须用 `^[+]`。hook 与探针里都放了断言，防止有人改回去。

**坑 2（行尾）**：被 `sh` 执行的 hook 必须是 **LF**，CRLF 会报 `bad interpreter`。
`.githooks/*` 与 `scripts/*.sh` 要在索引里标 `+x`（`git update-index --chmod=+x`）。

### 4.3 CI 必须真的跑测试

实测缺口：`audit_release.py` 不跑前端单元测试，`npm run build` 也不做类型检查。
于是「单测红」会一路推到远端。**CI 里必须显式 `npm run test`**（两个工作流都加）。

---

## 5. 两台设备轮流开发：操作流程

### 5.1 开工前

```powershell
git status          # 有未提交改动 → 停下说明，不要动它
git fetch origin
git pull --ff-only  # 分叉会直接报错，交给人决定
```

### 5.2 收工后

1. 跑相关检查（测试 / 探针）
2. 看 `git diff` 与 `git status`，确认没有运行时产物
3. `git commit` → `git push` → **确认推送成功**
4. 更新 `PROJECT_STATE.md`（在飞工作、下一步）

### 5.3 禁止清单（AI 也不许自己决定）

| 禁止 | 为什么 |
|---|---|
| `git push --force` / `--force-with-lease` | 覆盖远端历史，另一台设备的提交消失 |
| `git reset --hard` | 丢掉未提交改动（**本仓库真实发生过：冲掉 16 个文件编辑**） |
| `git checkout -- .` / `git restore .` 批量丢弃 | 同上，且看起来像「恢复正常」 |
| 允许分叉的 `git pull` | 产生无意义合并提交；用 `--ff-only` |
| push 被拒后自行 rebase/强推 | 先停下报告，由人决定 |

### 5.4 分支策略怎么选

| 场景 | `--ff-only` 够吗 | 做法 |
|---|---|---|
| **同一时间只有一台在改**（交替） | ✅ 够 | 直接在主线旁干活，收工 push |
| **两台同时改** | ❌ 不够（会分叉被拒） | 分支 + PR；合入前跑完测试 |
| push 到主线会自动发布（如本仓库） | ⚠️ 需注意 | 在分支上工作，避免每次 push 都发版 |

> 判定方法：`git rev-list --left-right --count HEAD...origin/main` 为 `0 0` 表示同步。

---

## 6. AI 上下文与交接

### 6.1 三个文件

| 文件 | 内容 | 更新时机 |
|---|---|---|
| `AGENTS.md` | 硬规则、Git 安全规则、验证真相、常用命令 | 规则变化时 |
| `PROJECT_STATE.md` | 项目是什么、当前版本、**在飞工作**、已知偏差、自检清单 | **每次提交** |
| `docs/guides/MULTI_DEVICE_SYNC.md` | 本项目同步边界（具体路径） | 边界变化时 |

### 6.2 「在飞工作」必须写清楚

```markdown
## 当前在飞的工作

| 范围 | 文件 | 意图 |
|---|---|---|
| ... | ... | ... |

**完成度**：代码已写 / 测试已跑（N 通过）/ 尚未打包
**下一步**（按序）：1. ... 2. ...
**开工前必读**：...
```

### 6.3 AI 本地记忆不是仓库的一部分

实测：Copilot 的「repo memory」存在
`%APPDATA%\Code\User\workspaceStorage\<hash>\GitHub.copilot-chat\memory-tool\memories\repo\`
—— **每台设备独立、不在 git 里**，换机后新 AI 完全看不到。因此：

- 值得保留的结论必须落进 `docs/engineering/archive/`（或本项目等价目录）并提交
- 换机前用 `git status` 确认工作树干净、`git push` 确认远端已收

---

## 7. 换机 15 分钟清单

```powershell
# 1) 装工具：Git、Python（按项目锁定版本）、Node 20+、Docker Desktop（Linux 容器）
# 2) clone（私有仓库先认证）
git clone <repo-url> MyProject; cd MyProject

# 3) 一键引导（Windows / Linux 均可）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\bootstrap-dev.ps1
sh scripts/bootstrap-dev.sh

# 4) 确认自动检查已开
git config --get core.hooksPath            # .githooks
python backend/scripts/check_sync_boundary.py   # 通过

# 5) 启动并验证
cd frontend; npm run test
Invoke-RestMethod http://localhost:6066/api/health
```

**不做的事**：不要拷贝 `data/`（除非要保留账号与已加密凭据，且 DB 与密钥成对）、
不要拷贝设备凭据目录、不要 `docker build`（验证功能用挂载或本地 dev）。

---

## 8. 检查「是否真的做到了」的实测办法

| 要验证 | 命令 | 期望 |
|---|---|---|
| 边界规则生效 | `python backend/scripts/check_sync_boundary.py` | `SYNC BOUNDARY CHECKS PASSED (N checks)` |
| hook 真会拦 | `echo x > .env.probe; git add -f .env.probe; git commit -m probe` | exit 1，打印拒绝 |
| hook 不误拦 | 改一行文档 → `git commit` | exit 0 |
| 干净 clone 可跑 | 新目录 `git clone` → `bootstrap` → 测试 | 全绿 |
| CI 真在跑测试 | 看 Actions 日志里有 `npm run test` | 出现 |
| 推送已全部同步 | `git status -sb` / `git rev-list --left-right --count HEAD...origin/main` | `## main...origin/main` / `0 0` |

---

## 9. 移植到新项目的清单（按顺序做）

1. `.gitignore`：按 §3.2 列全（**`.env.*` 要带 `!.env.example`**，只写 `.env` 不够）
2. `.gitattributes`：`* -text`（**不要** `text=auto eol=lf`；已入库 CRLF 的项目会重排几百文件）
3. `.githooks/pre-commit`：抄三条规则，注意 `^[+]` 与 LF
4. `.githooks/pre-push`：跑测试，留 `WP_SKIP_PREPUSH=1` 开关
5. `backend/scripts/check_sync_boundary.py`：把上述规则变成静态断言，接入 CI
6. `scripts/bootstrap-dev.{ps1,sh}`：设 `core.hooksPath` + 装依赖 + 提示
7. `AGENTS.md`：硬规则 + **Git 安全规则**（含「push 到主线会不会发布」）
8. `PROJECT_STATE.md`：单一事实来源；每次提交更新
9. CI：**显式跑测试**（不止跑审计脚本）
10. 迁移前跑一次 §8 的实测表

---

## 10. 与常见做法的差异（为什么这么选）

| 常见做法 | 本方案 | 原因 |
|---|---|---|
| 只在 `AGENTS.md` 写规则 | 规则 + hook + CI 三重 | 文档不是强制；真实事故反复绕过 `.gitignore` |
| `text=auto eol=lf` | `* -text` 冻结 | 已入库 CRLF 会被重排（本仓库实测 493 文件/16 万行 + 幻影 diff） |
| 只跑 audit 脚本 | CI 显式跑测试 | `npm run build` 不做类型检查，单测红会一路推上去 |
| 设备间拷 `data/` | 不拷；需要时 DB+密钥成对拷 | 缺密钥则加密凭据全失效；且会制造冲突 |
| AI 记忆当上下文 | 状态写进 `PROJECT_STATE.md` | AI 本地记忆不在 git，换机即失 |

---

## 11. NASPilot 的落地清单

| 项 | 值 |
|---|---|
| 边界文档 | [MULTI_DEVICE_SYNC.md](MULTI_DEVICE_SYNC.md) |
| 引导脚本 | `scripts/bootstrap-dev.ps1`（Windows）、`scripts/bootstrap-dev.sh`（Linux/NAS） |
| 钩子 | `.githooks/pre-commit`、`.githooks/pre-push`（LF，索引里 `100755`） |
| 探针 | `scripts/check_sync_boundary.py`（本地 + CI 都跑，40+ 项断言） |
| CI | `.github/workflows/docker-publish.yml`：`test` job 跑 pytest + 探针 + `npm test`；`docker` job `needs: test` |
| 测试基线 | 后端 `pytest backend/tests -q`（116 passed / 3 skipped）；前端 `npm test` = `node --test tests/api-refresh.test.mjs tests/sw-cache.test.mjs`（24 passed） |
| 状态文件 | `HANDOFF.md`（相当于本方案的 `PROJECT_STATE.md`；`docs/DEV_NOTES.md` 放长期知识） |
| 项目特有约束 | 行尾混合（221 CRLF / 56 LF）→ `.gitattributes` 用 `* -text` 冻结；`test_*.py` 已收窄为根目录 `/test_*.py`，`backend/tests/**` 新测试会正常进 git；`data/` 已清空重新忽略（原 `data/scripts/` 含明文口令）；push `main` 会推 GHCR `latest` 镜像（现已被 `test` job 门禁）；**验证功能不 build 镜像**（改源码 → `docker cp`/重启容器） |
