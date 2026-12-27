# 如何验证桌面 Demo

选命令见第 6 节。

相关文档：[第一次运行](tutorial-first-run.md) · [CONTRIBUTING](../CONTRIBUTING.md) · [换成这一版未签名包](how-to-upgrade-unsigned.md) · [项目架构](reference-project-architecture.md) · [桌面合同](reference-desktop-contracts.md) · [桌面语义检索](reference-desktop-retrieval.md) · [How to 启动检索浮窗](how-to-run-macos-semantic-query.md) · [How to 用一张表替换四库之一](how-to-replace-one-library.md) · [How to 下架一条已发布话术](how-to-retire-a-script.md) · [本机目录与当前发布](explanation-catalog-lease.md) · [API adapter 衔接](reference-api-adapter-handoff.md) · [失败安全说明](explanation-failure-safe-lifecycle.md) · [README](../README.md) · [执行清单](plans/2026-09-06-execution-goal.md) · [Windows 安装包 DRAFT](plans/2026-09-10-windows-package-and-device-verification.md) · [macOS M5 人工核验](how-to-verify-macos-m5.md) · [macOS 打包态远端](how-to-macos-packaged-product-remote.md) · [办公机远端](how-to-office-machine-product-remote.md) · [Linux 打包态远端](how-to-linux-packaged-product-remote.md)

> Demo 只用合成数据，不代发。默认狐狸可离线，显式 loopback 栈用本机 API。另验真实 OS 焦点、台前调度和外发资格。

---

## 0. 本机环境（验证前）

```bash
cd /path/to/customer-agent-prototype   # 仓根
export PATH="$HOME/homebrew/opt/node@24/bin:$HOME/homebrew/bin:$PATH"
hash -r
node -v    # 需要 v24.x
pnpm -v    # 项目锁定 11.19.0
```

按需用系统根证书和企业 CA。禁关 TLS 验证。

日常用 `pnpm start`，按需跑 Electron E2E 或打包。未知脚本查 `pnpm help:dev` 和仓根 `pnpm run`。

---

## 1. 先选命令

四个仓外检索文件在指定 API origin 时均带后缀。

| 范围 | 命令 | drag-settle 覆盖 | 生成图标 | 构建及前提 |
| --- | --- | --- | --- | --- |
| 狐狸几何、姿态、探头、FoxApp | `pnpm test:float` | 缺 Main 完整矩阵 | 否 | 否 |
| 狐狸与 App 图标合同 | `pnpm test:assets` | 否 | 否，仓内只读，另在临时目录自测 | 否 |
| Electron 浮窗 smoke | `pnpm test:e2e:float` | 仅 `@float` | 否 | 先 `pnpm build` |
| 静态与全量单测、组件 | `pnpm lint` `pnpm typecheck` `pnpm test` `pnpm build` | `pnpm test` 含 `overlay-controller-fox-settle`，实机另验 | 否 | 最后构建 |
| W6 非设备总门 | `pnpm check` | 全部单测、组件，实机另验 | 否 | 构建，生成并扫描非部署型正式服务候选 |
| W4 database | `pnpm test:db` | 无 | 否 | 构建 database，启动临时 PG15 |
| 全量 Electron Playwright | `pnpm test:e2e` | 浮窗与 Dashboard smoke，实机另验 | 否 | 是 |
| 本机未签名 macOS | `pnpm package:mac:local` | 否 | `generate:app-icons` | `pnpm build:services` 后跑桌面 `pnpm build` |
| M1 合成栈 | `node scripts/synthetic-stack/stack.ts start` | 否 | 否 | 先 `pnpm build:services`。**已有 `rel_6` MENOKIN 禁用 start**，见[检索浮窗](how-to-run-macos-semantic-query.md) |
| 仓外 `questions[]`（Doc2Query） | `pnpm retrieval:questions` | 否 | 否 | 仅仓外 `retrieval-index.json`，`--dry-run` 只计数。禁写工作树、禁 `stack start` |
| 仓外正文向量（embo-01） | `pnpm retrieval:embeddings` | 否 | 否 | 仅仓外 `retrieval-embeddings.json`。缺失或 hash 不符退回 BM25 正文 |
| 仓外 hydrate | `pnpm retrieval:hydrate` | 否 | 否 | 胶囊登录按当前发布写 `retrieval-hydrate.json`。CLI 用 `--from`，空快照和不大于现有文件的种子不覆盖。禁 `stack start` |
| 从未命中 | `pnpm retrieval:never-hit` | 否 | 否 | 对照仓外 hydrate 与 `retrieval-telemetry.json`。不记问句原文，不调 `/v1/search` |
| 正式 macOS 外发门禁 | `pnpm package:mac` | 否 | 同上 | 同上，但当前会因 Demo `appId` fail-closed |
| 本机未签名 Windows | `pnpm package:win` | 否 | 先生成 ICO | 先跑 electron-vite build |
| 本机未签名 Linux | `pnpm package:linux` | 否 | 先生成 PNG | 须在 **Linux** 上跑，macOS 交叉失败 |

---

## 2. 日常与全量检查

### 2.1 `pnpm test:float`

```bash
pnpm test:float
```

`apps/desktop` 实际执行

```text
vitest run \
  tests/unit/overlay-chrome-window.test.ts \
  tests/unit/overlay-geometry.test.ts \
  tests/unit/fox-presence.test.ts \
  tests/unit/fox-motion.test.ts \
  tests/unit/overlay-events.test.ts \
  tests/unit/fox-peek-access.test.ts \
  tests/component/FoxApp.test.tsx
```

| 能证明 | 不能证明 |
| --- | --- |
| overlay 窗工厂、几何常量、狐狸姿态分层、探头权限、FoxApp 组件合同 | **完整 drag-settle**：不跑 `apps/desktop/tests/unit/overlay-controller-fox-settle.test.ts`，不覆盖 Main `generation` / `settleId` / `commitFoxDragSettle` 矩阵 |
| 轻量、可反复跑 | 真实拖拽、真实台前调度、真实 OS 焦点 |

完整矩阵用 `pnpm test`。

### 2.2 `pnpm test:assets`

```bash
pnpm test:assets
```

`apps/desktop` 实际执行

```text
vitest run tests/unit/fox-head-assets.test.ts tests/unit/app-identity.test.ts
```

| 能证明 | 不能证明 |
| --- | --- |
| `apps/desktop/assets/` 下的 `fox-head-master.png`、`app-icon.png`、Dashboard 深色耳麦及候选路径合同 | 不运行 `pnpm generate:fox-head` 或 `pnpm generate:app-icons` 改仓内图标 |
| 临时目录内生成器自检 | 不创建第二真源 |

派生须显式运行脚本，见 [桌面合同](reference-desktop-contracts.md#11-公开-scripts-和模块图)。

### 2.3 `pnpm test:e2e:float`

```bash
pnpm test:e2e:float
```

`apps/desktop` 执行 `pnpm build && playwright test tests/e2e/smoke.spec.ts --grep @float`。

| 能证明 | 不能证明 |
| --- | --- |
| 构建并启动当前产物，验左右停靠、drag-settle、模拟舞台边界、局部 follow、睡眠、press、reduced motion 与 Dock 程序状态 | 实机台前调度、贴边悬停伸缩、程序坞点击、全局快捷键、OS 输入焦点与完整 Dashboard E2E |

### 2.4 全量静态 + 构建 + 全量 E2E

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
```

| 命令 | 能证明 | 不能证明 |
| --- | --- | --- |
| `pnpm lint` | ESLint 通过 | 运行时行为 |
| `pnpm typecheck` | `tsc --noEmit` 通过 | 打包签名 |
| `pnpm test` | Vitest 单测和组件，含 drag-settle、Dashboard 授权、合同、常规数据库、API mock 和失败关闭 | PG15 隔离集成、真实窗口和用户会话剪贴板持久化 |
| `pnpm build` | `electron-vite` 写 `apps/desktop/out/{main,preload,renderer}` | 可以发给客户 |
| `pnpm test:e2e` | 先 build，再跑全部 Playwright（浮窗交接、数字键复制、Dashboard 可信入口 / 单例 / 安全隔离 / Dock 恢复） | 真实设备门禁，见第 4 节 |

数据库实现、migration、runner、verifier 或 PG harness 变化时另跑

```bash
CUSTOMER_AGENT_PG15_BIN=/path/to/postgresql-15/bin pnpm test:db
CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/app.test.ts
```

两者用私有临时目录、Unix socket 和库，结束清理。禁连共享或生产库。前者验 migration/catalogue/ledger，后者验 runtime readiness、runtime/admin 角色隔离、策略函数和失败关闭。普通桌面改动免跑。

`pnpm test` 覆盖探头伸缩、Query 边角缩放、Dashboard 导航、主题、筛选和交互。透明 overlay 或 macOS draggable region 长拖不稳定，Playwright 默认不测。贴边伸缩、Query 边角缩放和侧栏拖拽按第 4 节实机验。`pnpm test:e2e` 截图在本机忽略的 `.gstack/qa-reports/screenshots/`。禁止沿用 `evidence/qa/2026-08-13/` 的 Query 高度。

---

## 3. 打包命令：输出路径、能证明 / 不能证明

禁止外发。`build.appId` 仍是 `local.demo.customer-agent`。

### 3.1 `pnpm package:mac:local`

输出目录：`release/local-unsigned/mac/`

预期产物（名称由 `productName` + `version` + `UNSIGNED` 组成）：

- `release/local-unsigned/mac/客服话术浮窗-<version>-mac-universal-UNSIGNED.dmg`
- `release/local-unsigned/mac/客服话术浮窗-<version>-mac-universal-UNSIGNED.zip`
- `release/local-unsigned/mac/mac-universal/*.app`（后验读取此目录；也可从 DMG/ZIP 打开同一份 `.app`）

构建后会跑 `apps/desktop/scripts/finalize-mac-package.mjs local`（删 `.blockmap`）和 `apps/desktop/scripts/verify-mac-package.mjs local`。

| 后验能证明 | 后验不能证明 |
| --- | --- |
| Universal 可执行文件同时含 `arm64` 与 `x86_64` | Developer ID 签名、公证、Gatekeeper 对外部下载放行 |
| 包内 `THIRD_PARTY_NOTICES.md` 与 Electron / Chromium 许可非空 | 本 Demo 自身已被授权分发给外包或客户 |
| 品牌 ICNS 门禁通过；无 `app-update.yml` / `latest*.yml` / `.blockmap` | 真实机器上的 Dock 观感、第一次打开的系统对话框 |
| 本地文件名含 `UNSIGNED`，`codesign --verify` **必须失败** | 「可以发给别人试」；Mac 人工验收 |
| 打包态只读 userData 的 `synthetic-stack.json`。首次离线初始化、`synthetic-offline.json`、`missing` 和 `synthetic-local` 保护见 P3 | 改环境变量或删除配置切换模式 |

外部下载通常被 Gatekeeper 拦截。Mac 须另做人工验收。

`pnpm package:mac:local` 先跑 `pnpm build:services`。干净树若跳过 `@customer-agent/contracts` 构建，electron-vite 无法解析入口。

#### 打包态接到本机合成栈

用 `pnpm package:mac:local` 验构建。另用 UNSIGNED `.app` 验合成查询。

1. `node scripts/synthetic-stack/stack.ts start` 写 Electron userData 的 `synthetic-stack.json`。目录为 macOS `~/Library/Application Support/客服话术浮窗 Demo/`，Windows `%APPDATA%\客服话术浮窗 Demo\`，Linux `~/.config/客服话术浮窗 Demo/`（优先 `XDG_CONFIG_HOME`）。文件仅含 `mode` 和两个精确 loopback origin，无 token。
2. 单独刷新用 `node scripts/synthetic-stack/stack.ts packaged-profile`。stdout 只打印路径。
3. 打开 `release/local-unsigned/mac/mac-universal/客服话术浮窗.app`，或安装同一目录下的 UNSIGNED DMG/ZIP

按 D1、M1 验在线合成配置。签名、公证、外发和 M5 人工验收另验。

### 3.2 `pnpm package:mac`

脚本是：

```text
node apps/desktop/scripts/verify-mac-release-env.mjs && node apps/desktop/scripts/package-macos.mjs distribution
```

前置通过后输出到 `release/distribution/`。产物禁带 `UNSIGNED`。构建后验 `codesign --verify --deep --strict`、`spctl --assess --type execute`、`xcrun stapler validate`。

`verify-mac-release-env.mjs` 遇到任一项即拒绝发包

- 不在 macOS 上构建
- 缺完整 Xcode（仅 Command Line Tools 不够）
- `appId` 以 `local.` 开头或包含 `.demo.`——**当前就是 `local.demo.customer-agent`**
- 没有 `Developer ID Application` 且未设 `CSC_LINK`
- 没有 Apple 公证凭证（API key / Apple ID / keychain profile 三选一）

公司确定长期 Bundle ID、安装证书并配置公证前，`pnpm package:mac` 应失败关闭。禁止降级为未签名包或声称已可正式外发。

### 3.3 `pnpm package:win`

输出目录：`release/local-unsigned/windows/`

预期产物：

- `release/local-unsigned/windows/客服话术浮窗-<version>-win-x64-UNSIGNED.exe`
- `release/local-unsigned/windows/win-unpacked/`（含 `resources/icon.ico` 与 `resources/synthetic-offline.json`）

Windows 仅支持 `local`，其他模式抛错。

`apps/desktop/scripts/verify-windows-package.mjs` 验 `UNSIGNED.exe`、无更新元数据、`win-unpacked/resources/icon.ico` 与 `apps/desktop/build/icon.ico` 字节一致、许可文件非空、`resources/synthetic-offline.json` 是精确 `{ "mode": "synthetic-offline" }`。

PE 内部图标、Authenticode / EV 签名、安装、任务栏图标和办公快捷键须在 Windows 实机验。禁止把未签名写成已签名。

2026-09-17 macOS 交叉打包 `pnpm package:win` 通过后验。 `客服话术浮窗 Demo-0.3.0-win-x64-UNSIGNED.exe`，`win-unpacked/resources/synthetic-offline.json` 精确 offline。[办公机安装、启动和卸载另验](how-to-office-machine-first-round.md)。

W6 在 GitHub Actions `Windows feasibility smoke` 的 Windows runner 用干净检出运行 `pnpm test:e2e:windows-feasibility` 和 `pnpm package:win`。E2E 启动 `apps/desktop/out/main/index.js`，不依赖 `apps/desktop/node_modules/@customer-agent/*` 嵌套解析。打包先构建 `packages/contracts` 的 runtime `dist`，electron-vite 内联进 main，打包前禁止 workspace 裸导入。

验证 Fox / Query 透明背景、快捷键注册、查询窗打开、干净退出及未签名产物后验。另验坐席实机、IME/DPI/读屏、OS 按键、GPU 合成、签名、更新、Pilot 和 D1–D5 会话。[安装与实机草案](plans/2026-09-10-windows-package-and-device-verification.md)未获批准，本文不授权打包。

### 3.4 `pnpm package:linux`

输出目录：`release/local-unsigned/linux/`

仅 Linux 主机和 `local` 模式可用，否则抛错。macOS 未打出 Linux 包。产物不含 PostgreSQL，未签名，禁止外发。

`apps/desktop/scripts/verify-linux-package.mjs` 检查非空 UNSIGNED AppImage 和无 `.blockmap` / `latest*`。Linux 启动、桌面图标和登录仍待[远端勾选](how-to-linux-packaged-product-remote.md)。

CI `Linux feasibility smoke` 在 ubuntu-latest 跑 `pnpm package:linux`，把 `*UNSIGNED*` 存为工作流产物，不发 Release。安装 Playwright/Electron 系统库后以 xvfb 跑 `@linux-feasibility`。核对 smoke 启动目标为 `out/`，确认运行的**不是** AppImage。AppImage、IME、签名和[远端](how-to-linux-packaged-product-remote.md)另验。

### 3.5 W6 正式服务候选产物

```bash
pnpm artifact:m0:build
pnpm artifact:m0:verify
```

两命令都要求干净树。builder 全量重建，`release/m0-formal-runtime-candidate/` 仅收 `.js`、`.d.ts`、`.json`，含 contracts、database（无 testkit）、API、消费锁和逐文件 SHA-256 manifest。

M0 仅证构建隔离，`deployable=false`、`runtime_activated=false`。核对 `build_git_sha` 等于 HEAD、合同身份通过 intake、锁与受控锁逐字节一致。拒收 source map、tests/testkit、符号链接、桌面合成 fixture、E2E 开关和常见凭证格式。

---

## 4. 真实设备 / OS 门禁（自动化代替不了）

以下须实机另验。

| 门禁 | 为什么自动化不够 |
| --- | --- |
| Dock 点击与图标、Cmd+Tab | `activate` 和 `app.dock.isVisible()` 仅反映程序状态 |
| 查询框键盘焦点 | BrowserWindow / WebContents 投递不能证明 OS 激活 |
| 全局快捷键 | 模拟注入不稳 |
| 台前调度边界 | `getBounds()` 无法验证真实 Stage Manager |
| macOS 折叠侧栏按钮 | CDP click 无法证明 OS 命中 |
| 跨实体多显示器拖拽 | 单屏开发机测不到 |
| Windows 玻璃是否模糊桌面 | 取决于 GPU / 合成器 |
| 签名、公证及外发 | `local.demo` appId 阻断 `package:mac` |

---

## 5. 空间占用与清理

先盘点，再预览清理范围。

```bash
pnpm workspace:size
pnpm workspace:check
pnpm clean:preview
```

`workspace:size` 单列发布包、依赖、已知构建输出及图标、Git、索引与报告。仓外 pnpm store、Playwright 和 Electron 缓存不计入且不清理。`categories[].bytes`、`totalBytes` 和清理报告按磁盘分配量统计，按 inode 去重。

`workspace:check` 按[分组与总预算](../scripts/workspace-hygiene.mjs)核算源码、测试、文档、资产、migration、生成源码和配置，另两组为 `contracts/upstream/` 与 `evidence/`，冻结项全计。FINAL-005-B 和 C 曾分别增加 531 和 121 KiB。`--remainder-budget-mib=N` 只改总量上限。禁用临时参数或删除冻结历史规避默认门禁。

`workspaceInventory.sourceBudgetGroups[].bytes` 和 `checkWorkspaceBudget` 的 `remainderBytes` 用逻辑字节。逐路径计文件长度或链接文本，含悬空链接，不跟随链接，硬链接和同内容文件分计，目录元数据不计。

`node_modules`、精确构建输出和派生图标、本地包、`.git`、`.codegraph` 与用户参考 ZIP 单列。未知输出、canonical 资产、配置和已提交生成源码仍计。改分组须据实另审，见[2026-10-09 预算记录](../evidence/qa/intake-size-closeout/README.md#批准后的正式预算检查)。

| 命令 | 行为 | 恢复方式 |
| --- | --- | --- |
| `pnpm clean:preview` | 默认 dry-run；列出本地未签名包、`apps/desktop/out/`、派生 `apps/desktop/build/icon.*`、测试报告、gstack QA 报告与 Vite 缓存 | 无改动 |
| `pnpm workspace:check` | 任一分组或总量超限即失败 | 定位增长，纠正误计或评审增量，禁止自动删除冻结输入 |
| `pnpm clean:generated` | 只删除上面的精确 allowlist | `pnpm build`、相应 `package:*` / 测试命令重新生成 |
| `pnpm clean:deep:preview` | 预览 generated + `node_modules` | 无改动 |
| `pnpm clean:deep` | 在 generated 之外删除根、API、database 与桌面包依赖目录；适合归档或依赖树严重陈旧时 | `pnpm install --frozen-lockfile`，再按需 `pnpm electron:install` |

`clean:generated` 直接执行，禁止追加 `--dry-run`。预览用 `clean:preview`。未知参数会被拒绝，不能抵消 `--apply`。

清理器核对包名、realpath 和精确 allowlist，拒绝符号链接、仓外路径、未知 scope 以及 `.git`、`.codegraph`、`apps/desktop/src`、`apps/desktop/assets`、`evidence`、`docs`、`apps/desktop/tests` 和 `clawd-on-desk-0.15.0.zip`。禁删冻结 QA、只读参考和 `docs/reference-api-adapter-handoff.md` 等衔接说明。

依赖按锁文件重建。安装包按 CI artifact / Release 策略保留，测试报告短期留存。共享 pnpm store 偶尔用 `pnpm store prune`，避免切分支反复下载。Playwright 复用系统缓存并回收未引用版本。

## 6. 选择检查范围

按 [AGENTS.md 第6节](../AGENTS.md#6-验证与证据) 选检查，注明未测的 Electron、打包和实机项。纯文档验引用、语义、`git diff --check` 和 `pnpm docs:check`。命令、CI 或构建输入变化按代码影响面验。

`pnpm verify:plan --base <commit>` 按 `scripts/verification-policy.mjs` 预览 CI（含未提交和新增文件）。文档轻检，代码跑 `PR fast gate`。主分支及手动 `CI gate` 异步验 PG15、正式候选和跨平台打包。失败、取消或缺结果均拦截。

开发按需跑 `pnpm lint`、`pnpm typecheck`、`pnpm test`（先建服务依赖）、`pnpm build`（构建和产物检查）。`pnpm test:e2e*` 自带桌面构建。`pnpm check:pr` 和 `pnpm check:desktop` 同验 workspace、lint、typecheck 和架构。前者加验策略，免全测和正式候选。后者加验桌面测试。主分支 `pnpm check` 用干净树全测并组装绑定 SHA 的正式候选。禁自动提交。

`pnpm test:g1a:e0:ci` 仅验合成 JSON 用例非空、无跳过。真实包 runner 须明确授权，CI 禁用。

## SOP

过敏售后切片 1 用独立合成 SOP 窗。`OverlayRole` 仍为 `fox | query`，`RendererRole` 增 `sop`。仅含「过敏」的售后问句显示入口，发货不走 SOP。

| 你想证明 | 命令 |
| --- | --- |
| SOP 树 / 几何 / 合同 / 入口 / 三屏渲染 | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/sop-model.test.ts tests/unit/sop-geometry.test.ts tests/unit/contracts.test.ts tests/unit/window-role.test.ts tests/unit/sop-window-ipc.test.ts tests/component/SopApp.test.tsx tests/component/QueryApp.test.tsx tests/unit/search-service.test.ts` |

人工运行 `pnpm dev`，从狐狸查 `过敏了怎么办`。点标题与卡片间的「打开过敏售后流程」进入凭证话术屏。SOP 窗 600×240 起，ACK 后贴合内容，上限 620，Windows feasibility 可高于旧 Query。Esc 或 × 收起后，同问句显示「继续过敏售后流程」。选严重程度时显示「先判断不适程度，再选路径。」，仅凭证步有「本步只给话术，不建单、不指令仓配」。复制卡无排名「1」。SOP 无「话术不准」，`pnpm test:float` 不覆盖 SOP。

## 话术不准（Query 切片 1）

Live UUID 经 `product:inaccuracy-report` 调 `POST /v1/inaccuracy-reports`，`ok` 才点亮「话术不准」并显「已记录，待话术师核实」。按 `query_id` + `script_id` 去重，单击不增待办行，待办不按稿计。S0 非 UUID 收起即清。`collection_disabled` 不发 HTTP。禁用 `copyAdopt`，1/2/3 只复制。EMPTY 仍 escalate。

| 你想证明 | 命令 |
| --- | --- |
| 话术不准入口与复制路径隔离 | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/QueryApp.test.tsx tests/component/QueryResultsPane.test.tsx tests/component/SopApp.test.tsx tests/unit/query-view.test.ts tests/unit/query-visual.test.ts tests/unit/product-search.test.ts tests/unit/product-search-ipc.test.ts` |

## 内容管理草稿（Dashboard 切片 1）

「内容管理」顶栏并排放会话徽章、取消和发布。「将替换」在「内容导入」折叠外，发布前须手选。选文件先显「正在读取」。本地预览 CSV 或 XLSX（首表），限 10MiB / 5000 行。快捷短语、产品话术、业务填写问题、客满话术表头映射到场景与话术，跳过空行和残行。Main 经 `dashboard:content-parse` 解析 ZIP XLSX，转义 sheet relationship id 再匹配，跳过越界及代理区 XML 实体。

一期仅管理员发布。`publishDraft` 经 `POST /v1/content/import` 导入，每 1.5 秒 `GET /v1/content/import/{id}`，429 再等 1.5 秒。校验到 staged 才 `POST /v1/content/publish`。回执两行，四库 delta 写入 `Announcement.summary`。SOP 写库见 Dashboard SOP 的 ops-loop。

| 你想证明 | 命令 |
| --- | --- |
| 草稿解析、xlsx 第一张表与正式来源文案 | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/coach-content-upload.test.ts tests/unit/xlsx-first-sheet.test.ts tests/unit/dashboard-content-parse.test.ts tests/unit/dashboard-content-preload.test.ts tests/unit/dashboard-content-ipc.test.ts tests/unit/content-frozen-import.test.ts tests/component/ContentModule.test.tsx tests/component/DashboardApp.test.tsx tests/unit/query-visual.test.ts` |
| 四库卡、发布回执、狐狸紫点、content-updated 不清 Top 3 | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/AnnounceModule.test.tsx tests/component/ContentModule.test.tsx tests/component/FoxApp.test.tsx tests/component/QueryApp.test.tsx tests/unit/library-delta.test.ts tests/unit/product-last-seen.test.ts tests/unit/product-announce.test.ts tests/unit/dashboard-layout.test.ts` |

## 话术优化待办（Dashboard live list/start/close）

「话术优化待办」用原窗口。`window.dashboardIteration` 通过产品会话 `GET /v1/metrics/iteration-tasks`，开始和关闭用 `POST /v1/events/iteration-tasks/{task_id}/start|close`。限 coach / owner，关闭不代表发布，不推送飞书。Query 已持久化「话术不准」，页脚仍提示计数尚未接入。

空列表显示「当前没有待办」，禁回退 DEMO 5 条。403 显示「坐席不能查看或处理话术优化待办」，无会话显示「当前没有产品会话，无法加载待办」，CAS 冲突显示「待办已更新，请刷新后再处理」。

无 `dashboardIteration` 的测试夹具才保留会话内合成演练（P0 横幅、「重置演练」、本地 CAS）。

| 你想证明 | 命令 |
| --- | --- |
| live 空列表、403、IPC 与 preload | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/IterationModule.test.tsx tests/unit/dashboard-iteration.test.ts tests/unit/dashboard-iteration-ipc.test.ts tests/unit/dashboard-iteration-preload.test.ts tests/component/DashboardApp.test.tsx tests/unit/dashboard-layout.test.ts tests/unit/contracts.test.ts` |
| API list/start/close 合同 | `pnpm --filter @customer-agent/api exec vitest run tests/iteration-task-routes.test.ts tests/iteration-task-repository.test.ts` |

## Dashboard SOP

一期侧栏「SOP」与 Query 独立窗分开。有会话和 `dashboardOps` 时，CSV（≤256KB）覆盖当前会话树，更新选中节点，仅管理员删除，导出本机 CSV。

| 你想证明 | 命令 |
| --- | --- |
| SOP / 检索账 / 话术草稿 / 软件目录 | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/SopLibraryModule.test.tsx tests/component/dashboard-live-actions.test.tsx tests/unit/dashboard-ops-loop.test.ts tests/component/DashboardApp.test.tsx tests/unit/dashboard-layout.test.ts tests/unit/contracts.test.ts` |
| API ops-loop 合同 | `pnpm --filter @customer-agent/api exec vitest run tests/ops-loop-routes.test.ts tests/ops-loop-repository.test.ts tests/ops-loop-csv.test.ts` |

人工验证远端登录 → 运营工作台 → SOP → 上传 CSV 显节点数。无会话不上传、不展示合成过敏树。

## 打包态显式离线（P3 第一刀）

各平台 userData 目录与 `synthetic-stack.json` 见第 3.1 节。当前包仅用精确的 extraResources 文件 `resources/synthetic-offline.json` 给空 profile 写入 `{ "mode": "synthetic-offline" }`。不会覆盖 `synthetic-local`。缺配置和精确 `synthetic-offline.json` 时拒启（`missing`）。

办公机待验安装、狐狸、快捷键唤起查询和卸载。残留 userData 须手动清理。此项不代替 M5。

2026-09-17 本机未签名 `package:mac:local` 产物 `release/local-unsigned/mac/mac-universal/客服话术浮窗 Demo.app` 用空 `--user-data-dir` 持续运行。`Contents/Resources/synthetic-offline.json` 和生成的 `synthetic-stack.json` 均为 `{"mode":"synthetic-offline"}`。另验办公机 Windows 安装卸载、Gatekeeper 和公证。

| 你想证明 | 命令 |
| --- | --- |
| 缺文件仍 missing；显式 offline；bundle seed 不覆盖 local | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/product-runtime-config.test.ts tests/unit/mac-platform-contract.test.ts tests/unit/windows-platform-contract.test.ts` |

## 打包 file:// 登录窗

chooser 加载 `out/renderer/assets/` 嵌套 hashed JS/CSS。`isChooserUrl` 仅允许 `file:` 的 `index.html` 和 renderer 资源，拒绝 `..` 和凭据，开发时另准 Vite origin。

| 你想证明 | 命令 |
| --- | --- |
| chooser 白名单、系统浏览器外开与飞书/账号文案 | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/product-login-window.test.ts tests/component/LoginApp.test.tsx` |

## 合成产品会话接入（D1）

开发态设 `CUSTOMER_AGENT_DESKTOP_API_ORIGIN` 和 `CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN` 后 `pnpm dev`。用不同的 `http://127.0.0.1:端口` 或 `https://公网主机名`，禁路径、userinfo、HTTPS 自定义端口和 `accounts.feishu.cn`。均空走 S0，缺一或有误拒启，失败禁回退。打包仅认 userData 的 `synthetic-stack.json`（`synthetic-local`、`product-remote`、`synthetic-offline`）。见[飞书](how-to-feishu-and-password-mac.md)、[开发 HTTPS](how-to-p4-remote-mac.md)、[办公机](how-to-office-machine-product-remote.md)。

Query 登录窗提交账号或校验飞书地址后 `openExternal` 唤起浏览器。可取消交换。`exchange` 成功才可查、复制。显示 `{操作者姓名} · 退出`（飞书 `name` 或用户 id），隐藏 `owner`、`agent`、`coach`，悬停显到期时间。退出清会话并尝试远端撤销。无加密存储禁登录，禁存明文。

登录前提示「登录后查询话术」，提交不显「请先合成登录」。胶囊 Dashboard 需登录，右键、Tray、程序坞可直开。失效或失败显框下红字，会话恢复即清。

先 `pnpm --filter @customer-agent/desktop build`，再 `pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/product-session.spec.ts`。Electron 配合成 HTTP 验登录窗先开、飞书和账号登录、失败或取消拦截、加密文件生命周期、Query 状态和凭据隔离。真实身份、PG 整链、人工和 Windows 另验。

### D2 合成查询与复制验证

沿用 D1 的两个 loopback 配置。登录后直接输入问句，无需手选平台、品类或 SKU。MiniMax 按 intent 路由，发货、地址和售后走全店，活动走活动类，点名款式才绑 SKU。有占位符时先填合成订单号或日期。复制成功只表示写入剪贴板，发送由坐席操作。macOS 上复制后、按 Esc、点狐狸头或再按快捷键收起 Query，键盘应直接回到原应用输入框。工作台、登录窗或 SOP 开着时禁止整应用 `app.hide()`。Windows 尚未实现焦点交还。

有 `productAnnounce` 时，每次查询先 `refreshAnnounce`。公告租约默认 600s，仅登录时刷新会沿用旧稿。未就绪触发 `drop('source_gate')`。查询中或已有结果时须显示「内容暂不可用，请联系话术师核实」（`source_gate`）或「服务暂不可用，请重试」（`unavailable`）。已登录空闲时两者静默。仅 `expired` 显示「当前版本已失效，请重新核验」。`refreshAnnounce` 只刷新公告租约。登录 persist 回写仓外 hydrate，`releaseId` 与公告不符则 `STALE`，点胶囊「登录」对齐，禁用 `stack start`。

`pnpm --filter @customer-agent/desktop exec vitest run tests/unit/product-search.test.ts` 验证候选归属、隔离、半开有效期、并发复制、取消和事件失败。`pnpm --filter @customer-agent/desktop exec vitest run tests/component/QueryApp.test.tsx` 验掉租约文案。`pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/product-session.spec.ts` 按 D1 构建和取证，验登录、搜索、复制和退出。

### D5 合成整链验证

在同一 SHA 运行 `CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api test:e2e:backend`。验证导入、worker、staged、发布、桌面 adapter 查询复制、回退后旧候选 STALE 和退出清空会话。组织审核在飞书文档，此合成导入链不等双人复核，下架仍须双审。adapter 经 loopback 直连已启动的 API。Dashboard、人工、Windows 实机和真实飞书另验。

## 本机合成栈（M1）

`scripts/synthetic-stack/stack.ts` 启动隔离 PG15（仅 Unix socket）、合成身份服务、API 和 worker，按 D5 发布合成话术。先跑 `pnpm build:services`，API 入口须为 `apps/api/dist/main.js`。

`start` 首次建库播种，复跑通常沿用发布。已有 MENOKIN `rel_6` 时会播种 `rel_7`，导致 hydrate 不匹配，提示「内容已变化」。此时禁用 `start`，只用 `status` 或 `stop`，检索走[启动检索浮窗](how-to-run-macos-semantic-query.md)。

```bash
node scripts/synthetic-stack/stack.ts start  # 启动并自检
node scripts/synthetic-stack/stack.ts status
node scripts/synthetic-stack/stack.ts restart
node scripts/synthetic-stack/stack.ts stop
node scripts/synthetic-stack/stack.ts destroy   # 再删除隔离 cluster
node scripts/synthetic-stack/stack.ts desktop  # 打印桌面环境
node scripts/synthetic-stack/stack.ts packaged-profile  # 写配置并打印 userData 配置路径
```

| 能证明 | 不能证明 |
| --- | --- |
| 可重复启停和重启，`/ready` 五项均 ok，登录到复制走 PG，端口冲突拒启并说明原因 | 真飞书、客户数据、生产拓扑、Windows 实机 |
| 仅停已登记且启动签名吻合的进程，禁连或清理既有 PG | 其他进程 |

`CUSTOMER_AGENT_STACK_ROOT` 默认 `~/.customer-agent-synthetic-stack/`，含数据、状态和 `logs/`。

`启动客服Agent.command` 跑 `stack.ts start`，按 `desktop` 的 origin 启动 Electron。

桌面按 D1 配置。开发和打包均须精确 loopback origin。`stack.ts start`、`desktop` 或 `packaged-profile` 写入打包态 `synthetic-stack.json`。缺失或非法时禁止接入，离线初始化见 P3。

`apps/desktop/src/shared/synthetic-catalog.ts` 统一提供商品显示名及后端 `product_scope_refs`。renderer 用只读 `product:catalog` IPC 获取，禁止硬编码 id 或名称。

### 真实栈端到端

栈已运行时：

```bash
pnpm --filter @customer-agent/desktop build
pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/synthetic-stack.spec.ts
```

Electron 经真实 API 和隔离 PG15 登录、读目录、查询、复制、退出。人工、Dock、Cmd+Tab、中文输入和台前调度另验。

### M3 业务异常（自动化，不是人工验收）

栈已运行时：

```bash
node scripts/synthetic-stack/anomaly-check.ts
```

| 能证明 | 不能证明 |
| --- | --- |
| 会话撤销后 `/auth/me` 与 `/v1/search` 401，重新登录恢复 | 真实飞书过期、人工点退出 |
| 停 API 后不可达，`stack start` 后 `/ready` 200 | 真实网络分区、生产拓扑 |
| 暂停权威来源后搜索 503 fail-closed；恢复只能 `destroy` + `start` | 人工 Query 红字。查询中的 announce `source_gate` 和 `unavailable` 文案见 D2 的 `tests/component/QueryApp.test.tsx` |
| 回退后桌面 `ProductSearch.copy` 对旧候选返回 `STALE`（`announce.allows()`） | 裸 `POST /v1/events/adoption` 拒绝旧 release；Mac 人工复制手感 |

用 `stack.ts anomaly status|session-revoke|source-suspend <id>` 注入异常。`source-suspend` 的 id 是 argv[4]。暂停后禁止用 `start` 播种恢复。

## FAQ P2 Query 接线

按[合成入口](how-to-develop-content-intake.md#p2-桌面-query-合成入口)配置独立宿主、来源权限、发布物和会话。M1 标准栈缺 FAQ 路由。在 `apps/desktop` 运行。

```sh
pnpm exec vitest run content-intake-query content-intake-usage.test product-runtime-config QueryApp QueryResultsPane
pnpm build
pnpm exec playwright test content-intake-query.spec.ts
# 拆封专项
pnpm exec vitest run content-intake-query.test -t 'FAQ applicability'
```

核对 FAQ 空结果。问句未匹配可修改。空范围按回车清除话术筛选，再按回车才重查。核对店铺、原问句和焦点，旧结果须撤回。仅选 SOP 条件时无清除按钮。读取失败或撤权应报错。

Vitest 验资格、取消、超限、提示、迟到结果、SK-72 换机和定时重启。换机未定、均排除、缺动作、改标题后旧动作或并列均留空。Electron 配合成 HTTP 验 Main、preload、登录窗、剪贴板原文。Windows GUI、包和飞书另验。

- 仅有未拆封稿时，「未拆封商品退款」应命中，「已拆封，用后不适已就医，要求退款」应留空，可展开「联系话术师」。补稿后各自仅命中对应稿。拆封状态不明时保留适用说明和联系入口。
- 「商品已拆封，想退货」不匹配发货稿，补退货稿后命中。
- 有「怎么更换收货地址」稿时，「收货地址怎么更换？」应命中。「会议室投影仪的灯泡怎么更换？」无结果和复制按钮，可展开联系入口。

### W5 候选与安装包联验

用 Node 24 和锁定的 pnpm。真实 Electron、loopback API 和临时 PG15 发布 FAQ 及同名 SOP 两份，验发现前后回执数、组名、首击打开和原请求恢复。

```sh
pnpm contracts:verify --profile=sopCandidates
pnpm build
CUSTOMER_AGENT_SOP_CANDIDATES_E2E=1 pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/sop-candidates-real-stack.spec.ts
```

在 macOS、Linux 或 Windows WSL 运行 `pnpm dev:sop-candidates:synthetic`，默认 `agent` 可查，无权加 `--identity=roster-nogrant`。等 `READY_SYNTHETIC_ONLY`，核对 `identity`，在 `expiresAt` 前验收。重跑或换身份先退出应用及宿主，换新宿主和新专用目录。

NSIS 即使换目录也会卸载同应用旧版。限一次性 Windows VM 或确认无同应用的专用 Windows。按 [W8](plans/2026-11-19-windows-customer-frontend-task-cards.md#w8--在同一个-windows-安装包验收) 核对 EXE 的 SHA-256，再安装并取消结束页自动运行。将 `synthetic-stack.json` 复制到新目录 `$testDir`，在 Windows PowerShell 预检回环端口。

```powershell
$config = Get-Content -Raw -LiteralPath (Join-Path $testDir 'synthetic-stack.json') | ConvertFrom-Json
curl.exe --noproxy '*' --max-time 5 -s -o NUL -w '%{http_code}\n' "$($config.apiOrigin)/v1/auth/me"
curl.exe --noproxy '*' --max-time 5 -s -o NUL -w '%{http_code}\n' "$($config.identityOrigin)/authorize"
```

预检须依次返回 `401`、`400`。`$appExe` 指向已装应用，运行 `& $appExe "--user-data-dir=$testDir"`。从狐狸打开 Query，登录前提交「合成入口」。在独立窗点「飞书登录」，经系统浏览器合成回跳，验原问句和焦点。

- `agent` 选「合成示例店」，查「合成入口」，核对 FAQ 和两个 SOP 候选。点候选办理，再查「洁面频次」核对原进度。并行开同模板时，再查「合成入口」并点击同组候选。
- `roster-nogrant` 登录后提交问句，应看到「查询权限或资料尚未就绪，请联系管理员核对。」

## FAQ 原生上传与报告

仅用 FAQ loopback 合成 profile。

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-upload.test.ts tests/unit/content-intake-native-files.test.ts tests/unit/content-intake-management.test.ts tests/unit/content-intake-management-ipc.test.ts tests/unit/product-http.test.ts tests/component/intake-management.test.tsx tests/component/intake-upload.test.tsx
node packages/content-intake/scripts/probe-issue-report.mjs
pnpm test:intake:desktop
```

默认 XLSX。CSV 另跑合成全栈。

```sh
pnpm build
CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E=1 CUSTOMER_AGENT_INTAKE_PURPOSE_RUNTIME=1 CUSTOMER_AGENT_INTAKE_INPUT_FORMAT=csv pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/content-intake-real-stack.spec.ts
```

CSV 用例核对 BOM、逗号、引号和多行正文原字节，回读 Excel 报告的 `CSV!H3`。修订发布后换另一普通客服复制同一正文。见[Mac 开发构建的两种格式证据](../evidence/qa/intake-csv-runtime/README.md)。

Main 选文件、存报告、二次确认发布。单测验文件及报告上限、停止等待、迟到响应、取消不提交、会话失效与原操作恢复。

[Electron 上传测试](../apps/desktop/tests/e2e/content-intake-real-stack.spec.ts)验工作簿选择、阻断报告落盘回读、整批更正修订、来源确认、人工质量检查和取消或确认直发。换普通客服查询并复制原文。新候选按 `direct-v1` 政策记录发布。实库核对审批绑定和审批事实均为 0，全程无 review HTTP。

文件、HTTP、PostgreSQL 15、Main/preload 和系统剪贴板均实际执行，文件框和确认框使用受控响应。真人 macOS 原生对话框、Windows GUI 和真实飞书另验。报告预算 probe 的实测仅限记录的合成规模，不能作所有 XLSX 的上界。跨边界改动仍须根 lint/typecheck/test/build。

## FAQ Mac 安装副本合成验收

按[打包约束](reference-packaging-and-signing.md)运行 `pnpm package:mac:local`。从 DMG/ZIP 解包到专用目录，核对副本与构建 app.asar 摘要，避免覆盖已安装应用。用以下命令选中该副本。

```sh
CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E=1 \
CUSTOMER_AGENT_INTAKE_PURPOSE_RUNTIME=1 \
CUSTOMER_AGENT_INTAKE_PACKAGED_EXECUTABLE='/绝对路径/客服话术浮窗.app/Contents/MacOS/客服话术浮窗' \
pnpm --filter @customer-agent/desktop exec playwright test \
  tests/e2e/content-intake-real-stack.spec.ts \
  tests/e2e/content-intake-permissions-real-stack.spec.ts \
  tests/e2e/content-intake-workspace-real-stack.spec.ts \
  tests/e2e/content-intake-rollback-real-stack.spec.ts \
  tests/e2e/content-intake-shop-directory-real-stack.spec.ts
```

上传、权限、四域、回退和店铺共五个文件八个场景，均用[安装/开发测试启动入口](../apps/desktop/tests/support/intake-electron.ts)。它在自有 userData 用 `0600` 写入 `synthetic-stack.json`，禁止覆盖，并让包通过文件 profile 连接一次性回环 HTTP/PG15。开发环境地址故意不可用。入口校验版本、`isPackaged`、executable 和 userData，每个安装场景记录身份和原生显示器几何。

executable 缺省用开发构建，拒绝空值、相对路径和无效文件。初始化失败仅关自有 Electron，成功由测试清理应用、PG 和临时目录。API 子进程解析。文件和确认框受控，真人 OS、Windows、签名、公证及真实资料另验。

CUA 实测原生选文件、取消零写入、确认发布一条。非开发维护者人工作业另验。[Mac 包证据](../evidence/qa/intake-mac-package/README.md)含产物、命令、首次路径别名断言失败和不明输入。

0.3.26 本地未签名包加 `CUSTOMER_AGENT_INTAKE_INPUT_FORMAT=csv` 仅切换主上传用例，其他和默认均为 XLSX。对话框受控，旧包 CUA 和人工作业证据不适用。见[CSV 安装副本闭环](../evidence/qa/intake-csv-runtime/README.md)。

UI 修正版沿用此入口，权限、四域、店铺、回退过 7 项，紧凑高度 CSV 过 1 项。[证据](../evidence/qa/intake-ui-mac-package-20261009/README.md)保留标准尺寸失败和设备 PARTIAL。

`332119e` 重建 0.3.26 DMG 解包副本，1180×760 下原版 CSV 过 1/1，另四文件 7/7。保留 960×600 失败。仅限合成自动化，对话框受控。见[Mac 标准尺寸安装态补证](../evidence/qa/intake-standard-mac-package-20261009/README.md)。

## FAQ 统一工作台

`pnpm test:intake:desktop` 验上传、回退、权限、店铺和[四域工作台](../apps/desktop/tests/e2e/content-intake-workspace-real-stack.spec.ts)，含 denied、跨窗退出、账号管理。受限 HTTP/PG15 发布后，Electron 按产品、活动、售前、售后读同一产物，系统同步版本一致，撤权刷新清正文。

仅有审核权限的管理员可 list/create/reset/disable，隐藏权限入口。口令未写可重试，写后丢响应只查原回执，实测新旧口令登录。仅有查询权限的管理员禁进设置、禁账号命令。Dashboard 刷新保留 Query 合法复制资格，禁用旧公告、内容、话术、SOP adapter。上传和权限页切导航保留输入和预览。光暗及最小窗证据在忽略目录 `.gstack/intake-workspace/`。办公 Windows 和人工系统窗另验。

仅当前店铺、商品和场景可见，未选维度只读通用内容。

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-catalog.test.ts tests/unit/content-intake-catalog-ipc.test.ts tests/component/intake-library.test.tsx tests/component/intake-dashboard-shell.test.tsx
```

证据、命令、跳过项和已知预算失败见[统一工作台记录](../evidence/qa/intake-unified-workspace/README.md)。

## FAQ 纠正回退

`pnpm test:intake:desktop` 跑上传闭环和[纠正回退](../apps/desktop/tests/e2e/content-intake-rollback-real-stack.spec.ts)。实际上传、确认来源、人工检查后直发两版。从工作台预览回退全部影响，Main 二次确认，取消不改发布数，确认创建新 release。换另一普通客服查询、比对和复制历史原文。验无 review HTTP，数据库审批绑定和审批事实均为 0。光暗截图在 `.gstack/intake-synthetic/rollback-*`。等主题过渡完再验无横向溢出。原生框用受控响应，真人 OS 和跨平台 GUI 另验。

定向验证：

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-rollback.test.ts tests/component/intake-rollback.test.tsx tests/unit/content-intake-management.test.ts
pnpm --filter @customer-agent/api test:intake:transactions
pnpm test:db:integration
```

只回退至上一发布版。须具备全部变更范围的当前资格，验来源、内容、基线。权限不足走纠正候选。直发免审批仍需人工质检和确认。结果未知只查回执或用原输入重试，禁换计划。旧发布或回退未知只查回执，禁转直发。混合目录旧审批沿用原政策，审批或来源失效禁用直发恢复。真实飞书、Windows GUI、生产装配和正式运行 ACL 另验。

### SOP 后继合同接收后的合成回归

仓根先 `pnpm build:services`，无需构建桌面。

```sh
pnpm --filter @customer-agent/api test:integration:sop
```

单 worker 串行跑 trusted-stage、media-delivery、row-deletion-candidate、media-capacity、pipeline-publication，开启 `CUSTOMER_AGENT_API_PG15_INTEGRATION=1` 和 `CUSTOMER_AGENT_API_SOP_PG15_INTEGRATION=1`。PR 数据库 lane 和 main CI 经 API `test:integration` 在构建、原集成测试后调用。改 SOP 测试、解析包、intake 实现或 API 脚本都触发该 lane。

前四组按 `generatedMigrationCatalogue` 全量核对迁移数及数据库状态。发布组验实体、投影原子写入、重放和不可变性。测试自建资料、身份、PG 和存储，显式注入实验 reader。生产 HTTP/Main 另审。
