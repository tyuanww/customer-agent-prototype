# 如何验证桌面 Demo

本页按「要证明什么 → 跑哪条命令 → 它实际证明了什么」组织。命令都可以复制。先看本机静态 / 自动化结果，再单独列出只有真实设备才能证明的门禁。

相关文档：[第一次运行](tutorial-first-run.md) · [CONTRIBUTING](../CONTRIBUTING.md) · [换成这一版未签名包](how-to-upgrade-unsigned.md) · [项目架构](reference-project-architecture.md) · [桌面合同](reference-desktop-contracts.md) · [桌面语义检索](reference-desktop-retrieval.md) · [How to 启动检索浮窗](how-to-run-macos-semantic-query.md) · [How to 用一张表替换四库之一](how-to-replace-one-library.md) · [How to 下架一条已发布话术](how-to-retire-a-script.md) · [本机目录与当前发布](explanation-catalog-lease.md) · [API adapter 衔接](reference-api-adapter-handoff.md) · [失败安全说明](explanation-failure-safe-lifecycle.md) · [README](../README.md) · [执行清单](plans/2026-09-06-execution-goal.md) · [Windows 安装包 DRAFT](plans/2026-09-10-windows-package-and-device-verification.md) · [macOS M5 人工核验](how-to-verify-macos-m5.md) · [macOS 打包态远端](how-to-macos-packaged-product-remote.md) · [办公机远端](how-to-office-machine-product-remote.md) · [Linux 打包态远端](how-to-linux-packaged-product-remote.md)

> 本 Demo 是合成数据、不代发。默认狐狸路径可以不接 API；显式 loopback 合成栈才接通本机 API。验证通过不等于可以正式发包，也不等于真实 OS 焦点 / 台前调度已被证明。

---

## 0. 本机环境（验证前）

```bash
cd /path/to/customer-agent-prototype   # 仓根
export PATH="$HOME/homebrew/opt/node@24/bin:$HOME/homebrew/bin:$PATH"
hash -r
node -v    # 需要 v24.x
pnpm -v    # 项目锁定 11.19.0
```

企业 CA 只适用于当前这台需要系统根证书的开发机，不是通用验证前置。不要关闭 TLS 验证。

`pnpm` 报未知脚本时跑 `pnpm help:dev`（打印黄金路径和下一步），再用 `pnpm run` 看仓根脚本。日常入口也可用 `pnpm start`。

本页**不**要求你现在执行 Electron E2E 或打包。下列命令按需使用；文档任务的范围选择见文末「选择检查范围」。

---

## 1. 先选命令

| 你想证明 | 命令 | 包含完整 drag-settle？ | 会生成图标吗？ | 会先 build 吗？ |
| --- | --- | --- | --- | --- |
| 狐狸几何 / 姿态 / 探头 / FoxApp 组件的日常回归 | `pnpm test:float` | **不含** Main 完整 drag-settle 矩阵 | 否 | 否 |
| 仓内现有狐狸 / App 图标合同仍成立 | `pnpm test:assets` | 否 | **否**（只读现有资产；临时目录自测不等于改仓） | 否 |
| 带 `@float` 标签的 Electron 浮窗 smoke | `pnpm test:e2e:float` | 只覆盖 smoke 里标注 `@float` 的用例 | 否 | **是**（脚本自身先 `pnpm build`） |
| 静态质量 + 全量 unit/component | `pnpm lint` `pnpm typecheck` `pnpm test` `pnpm build` | `pnpm test` 含 `overlay-controller-fox-settle`，仍不是真实 OS 拖拽 | 否 | `pnpm build` 本身是构建 |
| W6 统一非设备总门 | `pnpm check` | 含全量 unit/component，不含真实 OS 人工门 | 否 | 是；并生成/扫描非部署型正式服务候选 |
| W4 database 全门禁 | `pnpm test:db` | 不涉及桌面拖拽 | 否 | 会构建 database package，并启动一次性 PG15 cluster |
| 全量 Electron Playwright | `pnpm test:e2e` | 含浮窗与 Dashboard smoke，仍不是真实设备门禁 | 否 | **是** |
| 本机未签名 macOS 证明包 | `pnpm package:mac:local` | 否 | 会先 `generate:app-icons` | 会先 `pnpm build:services` 再桌面 `pnpm build` |
| 本机合成栈（M1） | `node scripts/synthetic-stack/stack.ts start` | 否 | 否 | 需要先 `pnpm build:services`。**若当前已是 `rel_6` MENOKIN，不要 start**，见 [检索浮窗](how-to-run-macos-semantic-query.md) |
| 仓外索引 `questions[]`（Doc2Query） | `pnpm retrieval:questions` | 否 | 否 | 只写仓外 `retrieval-index.json`（有 API origin 时带后缀）。`--dry-run` 只计数。禁止写进 git 工作树，不 `stack start` |
| 仓外正文向量（embo-01） | `pnpm retrieval:embeddings` | 否 | 否 | 只写仓外 `retrieval-embeddings.json`（有 API origin 时带后缀）。缺文件或 hash 失配时查询退回 BM25 正文 |
| 仓外 hydrate 对齐 | `pnpm retrieval:hydrate` | 否 | 否 | 点胶囊「登录」会按当前发布写仓外 `retrieval-hydrate.json`（有 API origin 时带后缀）。CLI `--from` 手工写入；空 snapshot 和不大于现有文件的种子 snapshot 不覆盖。不 `stack start` |
| 从未命中统计 | `pnpm retrieval:never-hit` | 否 | 否 | 对照仓外 hydrate 与 `retrieval-telemetry.json`（有 API origin 时带后缀）。不记问句原文，不打 leftover `/v1/search` |
| 正式 macOS 外发门禁 | `pnpm package:mac` | 否 | 同上 | 同上，但当前会因 Demo `appId` fail-closed |
| 本机未签名 Windows 证明包 | `pnpm package:win` | 否 | 会先生成 ICO | 会先 electron-vite build |
| 本机未签名 Linux 证明包 | `pnpm package:linux` | 否 | 会先生成 PNG | 须在 **Linux** 上跑；macOS 交叉会失败 |

---

## 2. 日常与全量检查

### 2.1 `pnpm test:float`

```bash
pnpm test:float
```

根命令会委派给 `apps/desktop`；包内实际执行：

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

完整 drag-settle 在 `pnpm test` 里，不在这条 fast loop。

### 2.2 `pnpm test:assets`

```bash
pnpm test:assets
```

根命令会委派给 `apps/desktop`；包内实际执行：

```text
vitest run tests/unit/fox-head-assets.test.ts tests/unit/app-identity.test.ts
```

| 能证明 | 不能证明 |
| --- | --- |
| 现有 `apps/desktop/assets/fox-head-master.png`、Dashboard 深色耳麦、`apps/desktop/assets/app-icon.png` 以及路径候选仍满足合同 | **不等于生成**。它不调用 `pnpm generate:fox-head` / `pnpm generate:app-icons` 去改仓内图标 |
| 生成器在临时目录的自检（若测试里用到） | 没有把临时产物写成新的 SSOT |

要重新派生图标，必须显式跑生成脚本，见 [桌面合同](reference-desktop-contracts.md#11-公开-scripts-和模块图)。

### 2.3 `pnpm test:e2e:float`

```bash
pnpm test:e2e:float
```

桌面包脚本定义是 `pnpm build && playwright test tests/e2e/smoke.spec.ts --grep @float`。

| 能证明 | 不能证明 |
| --- | --- |
| 当前构建产物能被 Playwright 拉起；`@float` 用例（左右停靠 / drag-settle、harness 下的舞台边界、局部 follow / 睡眠 / press、reduced motion、Dock 程序证据等） | 真实 macOS 台前调度、真实贴边 hover / retract、真实程序坞点击观感、真实全局快捷键投递、完整 Dashboard E2E（那些不带 `@float`） |
| 脚本**自身包含 build**；不要再假设「上次的 `apps/desktop/out/` 一定够用」 | OS 焦点一定落到输入框（自动化 activate ≠ 真实应用激活） |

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
| `pnpm test` | Vitest 全量 unit / component，**含** drag-settle、Dashboard 授权、合同、database 普通 lane 与 API mock/失败关闭 | PostgreSQL 15 隔离集成门禁、真实窗口、真实剪贴板持久化到用户会话 |
| `pnpm build` | `electron-vite` 写出 `apps/desktop/out/main`、`apps/desktop/out/preload`、`apps/desktop/out/renderer` | 可以发给客户 |
| `pnpm test:e2e` | 先 build，再跑全部 Playwright（浮窗交接、数字键复制、Dashboard 可信入口 / 单例 / 安全隔离 / Dock 恢复） | 真实设备门禁，见第 4 节 |

数据库实现、migration、runner、verifier 或 PG harness 有变化时，另跑：

```bash
CUSTOMER_AGENT_PG15_BIN=/path/to/postgresql-15/bin pnpm test:db
CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/app.test.ts
```

两条命令都只创建私有临时 data directory / Unix socket / database，结束后清理；不连接共享或生产数据库。前者证明 migration/catalogue/ledger，后者证明 runtime readiness、runtime/admin 角色隔离、策略函数完整性和失败关闭。普通桌面/UI 改动无需反复运行这些重门禁。

探头 / 缩回、Query 边角缩放，以及 Dashboard 导航、主题、筛选和模块交互由 `pnpm test` 中的 unit/component 测试覆盖；默认 Playwright 门禁不再执行透明 overlay 或 macOS draggable region 下不稳定的长鼠标拖拽。真实贴边 hover / retract、Query 边角缩放和侧栏拖拽仍按第 4 节实机验收。`pnpm test:e2e` 截图写到本机忽略的 `.gstack/qa-reports/screenshots/`。不要把历史 `evidence/qa/2026-08-13/` 里的像素尺寸抄成当前 Query 高度。

---

## 3. 打包命令：输出路径、能证明 / 不能证明

三类打包都**不是**「点一下就能外发」。本仓 `build.appId` 仍是 `local.demo.customer-agent`。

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
| 每个本地产物文件名带 `UNSIGNED`；`codesign --verify` **必须失败**（未签名） | 「可以发给别人试」；Mac 人工验收 |
| 打包应用只读 userData 下 `synthetic-stack.json`；缺文件且包内无精确 extraResources `synthetic-offline.json` 则 fail-closed `missing`。当前包会带该文件，空 userData 首次启动才 seed 离线 S0，不覆盖已有 `synthetic-local`，也不改读环境变量 | 环境变量可改打包客户端指向；删掉 userData 配置就能冒充离线 |

该包禁止外发。经外部渠道下载后通常会被 Gatekeeper 拦截。自动化后验和本机构建图**不能**写成 Mac 人工验收。

根命令 `pnpm package:mac:local` 会先 `pnpm build:services`。干净 worktree 若只跑桌面包脚本、未构建 `@customer-agent/contracts`，electron-vite 会在解析该包入口时失败。

#### 打包态接到本机合成栈

`pnpm package:mac:local` 只证明构建图。要用 UNSIGNED `.app` 跑合成查询链：

1. `node scripts/synthetic-stack/stack.ts start`（写入 Electron userData 下的 `synthetic-stack.json`：macOS `~/Library/Application Support/客服话术浮窗 Demo/`，Windows `%APPDATA%\客服话术浮窗 Demo\`，Linux `~/.config/客服话术浮窗 Demo/`（若设置 `XDG_CONFIG_HOME` 则走该目录）。只含 `mode` 与两个精确 loopback origin，无 token）
2. 需要单独刷新或打印路径：`node scripts/synthetic-stack/stack.ts packaged-profile`（stdout 只有路径，不含开发态环境变量）
3. 打开 `release/local-unsigned/mac/mac-universal/客服话术浮窗.app`，或安装同一目录下的 UNSIGNED DMG/ZIP

打包态**忽略** `CUSTOMER_AGENT_DESKTOP_API_ORIGIN` / `CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN`。缺文件或 origin 不合法则拒启，不回退 S0 fixture。这仍不是签名、公证、外发或 M5 人工验收。

### 3.2 `pnpm package:mac`

脚本是：

```text
node apps/desktop/scripts/verify-mac-release-env.mjs && node apps/desktop/scripts/package-macos.mjs distribution
```

若前置通过，输出目录将是 `release/distribution/`，产物**不得**带 `UNSIGNED`，构建后再做 `codesign --verify --deep --strict`、`spctl --assess --type execute`、`xcrun stapler validate`。

**当前仓库不能暗示已经可以正式发包。** `verify-mac-release-env.mjs` 会在以下任一条件失败时直接退出：

- 不在 macOS 上构建
- 没有完整 Xcode（不能只靠 Command Line Tools）
- `appId` 以 `local.` 开头或包含 `.demo.`——**当前就是 `local.demo.customer-agent`**
- 没有 `Developer ID Application` 且未设 `CSC_LINK`
- 没有 Apple 公证凭证（API key / Apple ID / keychain profile 三选一）

因此：在公司确定长期 Bundle ID、安装证书并配置公证之前，`pnpm package:mac` 的预期结果是 **fail-closed**，不会静默产出可误外发的未签名包。不要把「脚本存在」写成「正式包已打通」。

### 3.3 `pnpm package:win`

输出目录：`release/local-unsigned/windows/`

预期产物：

- `release/local-unsigned/windows/客服话术浮窗-<version>-win-x64-UNSIGNED.exe`
- `release/local-unsigned/windows/win-unpacked/`（含 `resources/icon.ico` 与 `resources/synthetic-offline.json`）

本仓没有 Windows `distribution` 路径。`mode !== 'local'` 会直接抛错。

`apps/desktop/scripts/verify-windows-package.mjs` 能证明：存在 `UNSIGNED.exe`、无更新元数据、`win-unpacked/resources/icon.ico` 与 `apps/desktop/build/icon.ico` 字节一致、许可文件非空、`resources/synthetic-offline.json` 是精确 `{ "mode": "synthetic-offline" }`。

它**不能**证明：PE 可执行文件内部图标资源、Authenticode / EV 签名、真实 Windows 安装、任务栏图标、办公机快捷键。对应验收必须在 Windows 设备上做。禁止把未签名产物写成已签名。

本机（macOS 交叉打包，2026-09-17）`pnpm package:win` 通过后验：产物 `客服话术浮窗 Demo-0.3.0-win-x64-UNSIGNED.exe`，`win-unpacked/resources/synthetic-offline.json` 为精确 offline 文档。**这不是办公机安装/启动/卸载验收。** 办公机勾选见 [how-to-office-machine-first-round.md](how-to-office-machine-first-round.md)。

W6 的 GitHub Actions `Windows feasibility smoke` 在 hosted Windows runner 上执行 `pnpm test:e2e:windows-feasibility` 与 `pnpm package:win`。定向 E2E 会实际启动 `apps/desktop/out/main/index.js`，不经过 `apps/desktop/node_modules/@customer-agent/*` 的嵌套解析；`package:win` 先构建 `packages/contracts` runtime `dist`，再让 electron-vite 把该包内联进 main，并在打包前检查产物不含 workspace 裸导入。该路径确认 Fox / Query 两个 overlay 使用透明背景、快捷键注册成功、查询窗可打开并能干净退出；它比“脚本存在”多证明一次 clean-checkout 的 Windows 运行路径与未签名产物后验，但仍不是企业坐席真机、IME/DPI/读屏、真实 OS 按键投递、GPU 合成观感、签名、更新、Pilot 或 D1–D5 产品会话验收。安装包与实机方案见 [DRAFT](plans/2026-09-10-windows-package-and-device-verification.md)，未批准开工，本页命令不得当作已授权打包。

### 3.4 `pnpm package:linux`

输出目录：`release/local-unsigned/linux/`

预期产物：文件名含 `UNSIGNED` 的 AppImage。`mode !== 'local'` 会直接抛错。非 Linux 主机会直接抛错。本机（macOS）**不得**把「脚本存在」写成「Linux 包已打出」。

`apps/desktop/scripts/verify-linux-package.mjs` 能证明：输出目录里有非空 UNSIGNED AppImage、无 `.blockmap` / `latest*` 更新元数据。它**不能**证明：在 Linux 上启动、桌面图标、远端登录。勾选见 [Linux 打包态远端](how-to-linux-packaged-product-remote.md)，全部未观察。

禁止把未签名产物写成已签名或可外发。不含 PostgreSQL。

CI `Linux feasibility smoke` 在 ubuntu-latest 上跑 `pnpm package:linux`，把 `*UNSIGNED*` 上传为 workflow artifact（不是 Release），安装 Playwright/Electron 系统库，再用 xvfb 跑 `@linux-feasibility`。Overlay smoke 启动的是打包过程打出的 `out/`，**不是** AppImage。仍不是 IME、签名或 [远端勾选](how-to-linux-packaged-product-remote.md)。

### 3.5 W6 正式服务候选产物

```bash
pnpm artifact:m0:build
pnpm artifact:m0:verify
```

`artifact:m0:build` 和 `artifact:m0:verify` 都只接受干净工作树；builder 会自行执行全包构建，避免把旧 `dist` 误绑定到当前提交。输出位于 `release/m0-formal-runtime-candidate/`，只允许 `.js`、`.d.ts`、`.json`，内容包括 contracts、database（排除 testkit）和 API 编译结果、合同消费锁及逐文件 SHA-256 manifest。manifest 固定 `deployable=false`、`runtime_activated=false`；验证器要求 `build_git_sha` 与当前 HEAD 一致、合同身份通过仓库 intake 验证、候选合同锁与仓库受控锁逐字节一致，并拒绝 source map、tests/testkit、符号链接、桌面合成 fixture 模块、E2E 开关和常见凭证格式。该目录是 M0 构建隔离证据，不是可部署生产包。

---

## 4. 真实设备 / OS 门禁（自动化代替不了）

下列事项即使 E2E 绿了也仍需实机：

| 门禁 | 为什么自动化不够 |
| --- | --- |
| 真实程序坞点击、Cmd+Tab、Dock 图标观感 | Playwright `activate` / `app.dock.isVisible()` 只是程序证据 |
| 真实键盘焦点进入查询输入框 | BrowserWindow / WebContents 投递与 OS 激活不是一回事 |
| 真实全局快捷键 | 自动化环境往往无法稳定注入 |
| 真实台前调度舞台边界 | 代码**接受** `getBounds()`；没有自动化套件能宣称「真实 Stage Manager 已证明」 |
| macOS 折叠侧栏按钮命中 | CDP click 不能冒充 OS 命中 |
| 跨实体多显示器拖拽 | 单屏开发机测不到 |
| Windows 玻璃是否模糊桌面 | 取决于 GPU / 合成器 |
| 正式签名 / 公证 / 外发 | 当前 `local.demo` appId 直接挡住 `package:mac` |

---

## 5. 空间占用与清理

Electron 项目的工作区体积通常主要来自可再生成内容，而不是 UI 源码。先审计，再清理：

```bash
pnpm workspace:size
pnpm workspace:check
pnpm clean:preview
```

`workspace:size` 按磁盘分配量拆分 `release/`、各 workspace 包的 `node_modules/` 与已知构建输出、精确派生图标、`.git/`、本地工具索引 / 报告与其余源码。项目外的 pnpm store、Playwright / Electron 下载缓存不会算进工作区总量，也不会被仓内清理脚本修改。

`workspace:check` 按现有三组检查全部保留输入。源码、测试、文档、资产、migration、生成源码与配置的上限为 **22.5 MiB + 652 KiB**，`contracts/upstream/` 冻结合同为 **26.1 MiB**，`evidence/` 冻结证据为 **10.5 MiB**，默认总体上限为 **54.8 MiB + 652 KiB**。FINAL-005-B 按实际逻辑字节核算生成类型闭包、0085 源与产物、正常链实现及测试，增加 531 KiB 配额。FINAL-005-C 对 0086 源与产物、query facts、HTTP 测试和说明核算实际保留输入，增加 121 KiB。分组或总量任一超限均非零退出，合同和证据完整计费。

预算统计采用逻辑字节：普通文件按实际内容长度，符号链接按链接文本的字节长度（含悬空链接），不跟随链接，目录不计元数据。同一源路径只计一次；不同路径即使内容相同或互为硬链接，也分别计入各自所属分组。`workspaceInventory` 的 `sourceBudgetGroups[].bytes` 和 `checkWorkspaceBudget` 的 `remainderBytes` 使用此口径；`categories[].bytes`、`totalBytes`、`workspace:size` 与清理报告继续使用 allocated bytes（磁盘分配量，按 inode 去重），用于盘点占用和预计回收空间，不能用来限制跨平台源内容。

`node_modules`、精确已知构建输出/派生图标、本地发布包、`.git`、`.codegraph` 和用户参考 ZIP 继续单列；未知输出、canonical 资产、构建配置和已提交 generated source 不会被宽泛排除。历史分组依据及2026-10-09批准记录见[预算收尾证据](../evidence/qa/intake-size-closeout/README.md#批准后的正式预算检查)。`--remainder-budget-mib=N` 只改变总量上限，不能绕过分组门禁；分组政策变更须根据真实构成另行审阅，不能删除冻结历史或仅靠临时参数使默认门禁显绿。

| 命令 | 行为 | 恢复方式 |
| --- | --- | --- |
| `pnpm clean:preview` | 默认 dry-run；列出本地未签名包、`apps/desktop/out/`、派生 `apps/desktop/build/icon.*`、测试报告、gstack QA 报告与 Vite 缓存 | 无改动 |
| `pnpm workspace:check` | 检查三个保留输入分组的逻辑字节 22.3/16/10.5 MiB 上限及总量 48.1 MiB 上限 | 按输出定位增长归属；纠正误计或评审必要增量后重跑，不自动删除冻结输入 |
| `pnpm clean:generated` | 只删除上面的精确 allowlist | `pnpm build`、相应 `package:*` / 测试命令重新生成 |
| `pnpm clean:deep:preview` | 预览 generated + `node_modules` | 无改动 |
| `pnpm clean:deep` | 在 generated 之外删除根、API、database 与桌面包依赖目录；适合归档或依赖树严重陈旧时 | `pnpm install --frozen-lockfile`，再按需 `pnpm electron:install` |

`clean:generated` 本身就是执行入口，不要给它追加 `--dry-run`。预览必须使用独立的 `clean:preview`；CLI 会拒绝未知参数，避免把无效参数误认为已经覆盖了 `--apply`。

清理器会核对仓库包名、realpath 和精确 allowlist；遇到符号链接、仓外路径或未知 scope 会 fail-closed。它永远不接受 `.git`、`.codegraph`、`apps/desktop/src`、`apps/desktop/assets`、`evidence`、`docs`、`apps/desktop/tests` 和 `clawd-on-desk-0.15.0.zip` 作为目标。冻结 QA 证据、用户只读参考，以及 `docs/reference-api-adapter-handoff.md` 这类衔接说明都不是缓存，清理脚本不得删除。

业内通常把依赖视为锁文件可重建内容、把安装包交给 CI artifact / Release 的保留策略，而不是长期堆在源码工作区；测试报告应短期保存；共享 pnpm store 只偶尔运行 `pnpm store prune`，避免切旧分支时反复下载；Playwright 浏览器使用系统级共享缓存及其自身的未引用版本回收。

## 6. 选择检查范围

验证范围以 [AGENTS.md 第6节](../AGENTS.md#6-验证与证据) 为准；本页只解释命令和证据边界。普通文档任务执行 `git diff --check`、`pnpm docs:check` 及引用/语义核对；不默认运行 lint/typecheck/test/build。命令、CI 或构建输入实际变化时，按其代码影响面验证。

`pnpm verify:plan --base <commit>` 显示本地差异的 CI 路由（包含未提交与新增文件）。机器分类由 `scripts/verification-policy.mjs` 唯一拥有：文档走轻量预检，代码改动进入 PR 快速门禁；主分支和手动运行再执行完整异步 CI，包含 PG15、正式候选和跨平台打包。PR workflow 以 `PR fast gate` 汇总，主分支 workflow 以 `CI gate` 汇总，失败、取消或缺失输出不能放行。

`pnpm test` 构建服务依赖一次并执行测试；`pnpm build` 只构建和检查生成物。PR 快速门禁使用 `pnpm check:pr`，覆盖 workspace、lint、typecheck、架构边界和工作流策略测试，不组装正式候选或运行全量测试。干净候选的 `pnpm check` 在主分支完整 CI 中执行测试并组装绑定 SHA 的正式候选。桌面局部开发可使用 `pnpm check:desktop`，覆盖 workspace、lint、typecheck、架构边界和桌面测试。未提交开发使用 `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build`；不得为了运行 `pnpm check` 自动提交。`pnpm test:e2e*` 自带桌面 build，不需要紧邻先执行另一次桌面 build。

PG lane 的 `pnpm test:g1a:e0:ci` 仅允许纯合成输入，并核对 JSON 测试结果实际有用例且无跳过。真实包 runner 继续只在既有明确授权入口运行，不由 CI 启用。

未运行的 Electron、打包或设备验证不得写成通过。

## SOP

过敏售后流程切片 1 是**合成**独立 SOP 窗，不是 Query 的第三种 overlay 角色，也不是产品远端发货查询的必经步。`OverlayRole` 仍只有 `fox | query`；`RendererRole` 增加 `sop`。问句须含「过敏」且判成售后（例如 `过敏了怎么办`）才出现入口；查发货不会出 SOP。

| 你想证明 | 命令 |
| --- | --- |
| SOP 树 / 几何 / 合同 / 入口 / 三屏渲染 | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/sop-model.test.ts tests/unit/sop-geometry.test.ts tests/unit/contracts.test.ts tests/unit/window-role.test.ts tests/unit/sop-window-ipc.test.ts tests/component/SopApp.test.tsx tests/component/QueryApp.test.tsx tests/unit/search-service.test.ts` |

黄金路径（人工）：`pnpm dev` → 狐狸头 → `过敏了怎么办` → 结果标题和卡片之间的 banner +「打开过敏售后流程」→ 凭证话术屏。SOP 窗 600×240 起壳，ACK 后 hug，高度上限 620。Esc / × 收起后，同一 Query 结果应改成「继续过敏售后流程」。选严重程度时有「先判断不适程度，再选路径。」；凭证步才有「本步只给话术，不建单、不指令仓配」。复制卡没有排名「1」。Windows feasibility 允许过敏 hug 比旧 Query 更高，不把 620 当成失败。不要跑 `pnpm test:float` 来证明 SOP。SOP 卡片没有「话术不准」。

## 话术不准（Query 切片 1）

结果卡发丝按钮「话术不准」文案「已记录，待话术师核实」。Live UUID 查询走 `product:inaccuracy-report` → `POST /v1/inaccuracy-reports`，等 `ok` 才点亮；同一 `query_id` + `script_id` 由服务端去重。S0 非 UUID 只记在本浮窗会话，收起查询后丢弃。`collection_disabled` 不发 HTTP。不走 `copyAdopt`。数字键 1/2/3 仍只复制。EMPTY 无命中继续 escalate。Dashboard 待办页仍不展示按稿聚合次数；单次点击不会在待办列表里长出一行。

| 你想证明 | 命令 |
| --- | --- |
| 话术不准入口与复制路径隔离 | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/QueryApp.test.tsx tests/component/QueryResultsPane.test.tsx tests/component/SopApp.test.tsx tests/unit/query-view.test.ts tests/unit/query-visual.test.ts tests/unit/product-search.test.ts tests/unit/product-search-ipc.test.ts` |

## 内容管理草稿（Dashboard 切片 1）

「内容管理」顶栏是会话徽章加同一行取消 / 发布；「将替换」在折叠外；导入折成「内容导入」。本地解析 CSV 或 xlsx 成待发布预览。xlsx 只读第一张表。中文表头（快捷短语 / 产品话术 / 业务填写问题 / 客满话术）映射到场景与话术；空白或不完整行跳过。zip xlsx 经 `dashboard:content-parse` 由 Main 解析，不再按二进制 fail-close，也不再使用 50 行 / 64KiB 上限。sheet relationship id 会转义后再匹配；越界或代理区 XML 实体跳过，不抛错。发布前必须手选将替换。管理员发布：`publishDraft` 内部 `POST /v1/content/import` 后 `GET /v1/content/import/{id}` 每 1.5 秒一次，429 再等 1.5 秒；校验通过 staged 后 `POST /v1/content/publish`，回执两行并把四库 delta 写入 `Announcement.summary`。一期发布仅管理员。选文件先显示「正在读取」。上限与后端对齐：10MiB / 5000 行。SOP 写库走 ops-loop，见下方 Dashboard SOP。

| 你想证明 | 命令 |
| --- | --- |
| 草稿解析、xlsx 第一张表与正式来源文案 | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/coach-content-upload.test.ts tests/unit/xlsx-first-sheet.test.ts tests/unit/dashboard-content-parse.test.ts tests/unit/dashboard-content-preload.test.ts tests/unit/dashboard-content-ipc.test.ts tests/unit/content-frozen-import.test.ts tests/component/ContentModule.test.tsx tests/component/DashboardApp.test.tsx tests/unit/query-visual.test.ts` |
| 四库卡、发布回执、狐狸紫点、content-updated 不清 Top 3 | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/AnnounceModule.test.tsx tests/component/ContentModule.test.tsx tests/component/FoxApp.test.tsx tests/component/QueryApp.test.tsx tests/unit/library-delta.test.ts tests/unit/product-last-seen.test.ts tests/unit/product-announce.test.ts tests/unit/dashboard-layout.test.ts` |

## 话术优化待办（Dashboard live list/start/close）

「话术优化待办」不是新窗口。有 `window.dashboardIteration` 时走产品会话：`GET /v1/metrics/iteration-tasks` 列表，`POST /v1/events/iteration-tasks/{task_id}/start|close` 开始/关闭。仅 coach / owner；空列表合法，文案「当前没有待办」，不得回落 DEMO 5 条。坐席 403 文案「坐席不能查看或处理话术优化待办」。没有产品会话时「当前没有产品会话，无法加载待办」。CAS 冲突显示「待办已更新，请刷新后再处理」。关闭不等于已发布。无飞书推送。Query「话术不准」已 persist；本页脚注仍写计数尚未接入。

无 `dashboardIteration` 的测试夹具才保留会话内合成演练（P0 横幅、「重置演练」、本地 CAS）。

| 你想证明 | 命令 |
| --- | --- |
| live 空列表、403、IPC 与 preload | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/IterationModule.test.tsx tests/unit/dashboard-iteration.test.ts tests/unit/dashboard-iteration-ipc.test.ts tests/unit/dashboard-iteration-preload.test.ts tests/component/DashboardApp.test.tsx tests/unit/dashboard-layout.test.ts tests/unit/contracts.test.ts` |
| API list/start/close 合同 | `pnpm --filter @customer-agent/api exec vitest run tests/iteration-task-routes.test.ts tests/iteration-task-repository.test.ts` |

## Dashboard SOP

侧栏「SOP」是五个一期模块之一，不是 Query 的独立 SOP 窗。有产品会话且存在 `dashboardOps` 时：上传 CSV（≤256KB）覆盖当前会话树，更新针对选中节点，删除仅管理员，导出是本机 CSV。没有会话时保持未接入，不把合成过敏树当运营目录。过敏停手文案尚未校验。

| 你想证明 | 命令 |
| --- | --- |
| SOP / 检索账 / 话术草稿 / 软件目录 | `pnpm --filter @customer-agent/desktop exec vitest run tests/component/SopLibraryModule.test.tsx tests/component/dashboard-live-actions.test.tsx tests/unit/dashboard-ops-loop.test.ts tests/component/DashboardApp.test.tsx tests/unit/dashboard-layout.test.ts tests/unit/contracts.test.ts` |
| API ops-loop 合同 | `pnpm --filter @customer-agent/api exec vitest run tests/ops-loop-routes.test.ts tests/ops-loop-repository.test.ts tests/ops-loop-csv.test.ts` |

黄金路径（人工）：产品远端登录 → 打开运营工作台 → SOP → 上传 CSV 看到节点数；没有产品会话时点上传仍是未接入。不要把它当成 Query「打开过敏售后流程」。

## 打包态显式离线（P3 第一刀）

缺 `synthetic-stack.json` 且包内没有精确 `synthetic-offline.json` 时仍是 fail-closed `missing`，**不会**变成 S0。当前安装包把 `resources/synthetic-offline.json` 打进 extraResources；userData 还没有 profile 时才拷成 `{ "mode": "synthetic-offline" }`。已有 `synthetic-local` 不覆盖。macOS userData：`~/Library/Application Support/客服话术浮窗 Demo/synthetic-stack.json`。Windows：`%APPDATA%\客服话术浮窗 Demo\synthetic-stack.json`。Linux：`~/.config/客服话术浮窗 Demo/synthetic-stack.json`（`XDG_CONFIG_HOME` 优先）。

办公机首轮勾选（未在本仓代填实机结果）：安装 → 启动出现狐狸头 → 快捷键唤起查询 → 卸载。卸载可能留下 userData，需手工删除上述目录。本勾选不是 M5 验收。

本机未签名 mac 包（2026-09-17，`package:mac:local` 产物 `release/local-unsigned/mac/mac-universal/客服话术浮窗 Demo.app`）：`Contents/Resources/synthetic-offline.json` 为精确 `{"mode":"synthetic-offline"}`。用 `--user-data-dir` 指向空目录启动后写出同样内容的 `synthetic-stack.json`，进程保持运行。**这不是办公机 Windows 安装/卸载验收**，也不代替 Gatekeeper / 公证。

| 你想证明 | 命令 |
| --- | --- |
| 缺文件仍 missing；显式 offline；bundle seed 不覆盖 local | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/product-runtime-config.test.ts tests/unit/mac-platform-contract.test.ts tests/unit/windows-platform-contract.test.ts` |

## 打包 file:// 登录窗

打包态 chooser 必须能加载 `out/renderer/assets/` 下嵌套 hashed JS/CSS。`isChooserUrl` 放行 `file:` 的 `index.html` 与 renderer 资源，拒绝 `..` / 凭据 / 非 file（开发态 Vite origin 除外）。

| 你想证明 | 命令 |
| --- | --- |
| chooser 白名单、系统浏览器外开与飞书/账号文案 | `pnpm --filter @customer-agent/desktop exec vitest run tests/unit/product-login-window.test.ts tests/component/LoginApp.test.tsx tests/e2e/product-session.spec.ts` |

## 合成产品会话接入（D1）

仅开发态显式设置 `CUSTOMER_AGENT_DESKTOP_API_ORIGIN` 与 `CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN` 后运行 `pnpm dev`。两者须不同，且各自是 `http://127.0.0.1:端口` 或 `https://公网主机名`（无路径、无 userinfo、https 不要自定义端口）。桌面 origin **不能**写成 `accounts.feishu.cn`。缺一项或非法 origin 拒启。打包态忽略这两项环境变量，只读 userData 里的 `synthetic-stack.json`（`synthetic-local` / `product-remote` / `synthetic-offline`）。无配置继续显式 S0。接入故障不回退 S0。真飞书见 [方案 C how-to](how-to-feishu-and-password-mac.md)；HTTPS 远端见 [P4 how-to](how-to-p4-remote-mac.md)。

Query 的「登录」打开独立受控登录窗（窗标题「登录」）。飞书走系统浏览器（校验后 `openExternal`），账号仍在本窗提交；打开浏览器后再点取消会中止会话交换。成功以 `exchange` 拿到产品会话为准，返回后显示 `{操作者姓名} · 退出`（飞书 `name`，否则用户 id；禁止把 `owner` / `agent` / `coach` 画在查询主路径），悬停可见到期时间；退出立即清除本地会话并尝试远端撤销。加密存储不可用时不登录、不落明文。未登录时输入框占位「登录后查询话术」，点查询不再另写一条「请先合成登录」notice。未登录时点胶囊 Dashboard 图标同样先走「登录」，成功后才打开工作台；取消则不打开。右键 / Tray / 程序坞仍直接打开工作台。失效与失败仍显示在输入框下（危险色）。恢复已登录会话不得残留红字。D2 起登录后可查询复制；不得再写成 D1 之后仍未接通搜索。打包态若设置上述环境变量会拒启；产品远端验收走 userData `synthetic-stack.json`，见 [办公机远端](how-to-office-machine-product-remote.md)，不是这条开发态 env。

自动化窗口验收：`pnpm --filter @customer-agent/desktop build` 后运行 `pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/product-session.spec.ts`。该测试使用真实 Electron 与合成 HTTP double，校验加密文件生命周期、Query 状态及 token 不跨 preload；不等于真实身份、PG 整链或人工/Windows 验收。

### D2 合成查询与复制验证

沿用 D1 的两个 loopback 配置。登录后即可查询：不要选手动平台/品类/SKU。问句由 MiniMax 规划 intent 路由——发货/地址/售后走全店，活动走活动类，问句点到款名才绑 SKU。有占位符的候选须填写合成订单号或日期后复制。复制成功只表示剪贴板写入，不表示发送。macOS 上收起 Query（复制后、Esc、点狐狸头或再按快捷键）应把键盘还给刚才的应用输入框，不必再点那个窗口。工作台 / 登录窗 / SOP 正开着时不整应用 `app.hide()`。Windows 交还焦点尚未做。

有 `productAnnounce` 时，**每次**点查询都先 `refreshAnnounce` 再检索，不只在第一次查询或下次登录时对齐公告（租约默认 600s，只靠登录会让坐席继续用旧稿）。lease 未就绪会 `drop('source_gate')`。查询进行中或已有结果时，overlay 必须显示「内容暂不可用，请联系话术师核实」（`source_gate`）或「服务暂不可用，请重试」（`unavailable`），不得空白，也不得画「当前版本已失效」。空闲已登录输入态这两类原因仍静默。只有 `expired` 才画「当前版本已失效，请重新核验」。`refreshAnnounce` 只更新公告租约；仓外 hydrate 快照仍在登录 persist 时回写。hydrate 的 `releaseId` 对不上当前公告时仍是 `STALE`，要点胶囊「登录」回写快照，不要 `stack start`。

`pnpm --filter @customer-agent/desktop exec vitest run tests/unit/product-search.test.ts` 检查候选归属、隔离、半开有效期、并发复制、取消及事件失败。`pnpm --filter @customer-agent/desktop exec vitest run tests/component/QueryApp.test.tsx` 检查查询中 `source_gate` / `unavailable` 掉租约时的 overlay 文案，且不得出现「当前版本已失效」。`pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/product-session.spec.ts` 在 build 后运行真实 Electron 登录/搜索/复制/退出，HTTP 为合成 double；不是 PG 整链、人工观察或 Windows 实机证据。

### D5 合成整链验证

`CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api test:e2e:backend` 在同一 SHA 上跑导入→worker→staged→发布→桌面 adapter 查询复制→回退后旧候选 STALE→退出清空会话。组织审核在飞书文档，产品内不再 park 双人复核。桌面 adapter 经 loopback 调用已启动的 API 进程，不经 Dashboard，不等于人工观察、Windows 实机或真实飞书。

## 本机合成栈（M1）

`scripts/synthetic-stack/stack.ts` 启动一套属于本任务的本机合成环境：私有 PostgreSQL 15 cluster（仅 Unix socket，无 TCP 监听）、合成身份提供方、API、worker，并把合成话术通过真实的导入→worker→staged→发布链写入。组织审核在飞书；产品内不再 park 双人复核。

**`start` 会播种。** 当前本机若已经发布 `rel_6` MENOKIN 话术，不要再 `start`：它会写成合成种子 `rel_7`，桌面 hydrate 对不上就会「内容已变化」。已有栈只 `status` / `stop`；检索开发见 [How to 启动检索浮窗](how-to-run-macos-semantic-query.md)。API 进程必须是 `apps/api/dist/main.js`。

```bash
node scripts/synthetic-stack/stack.ts start     # 准备 + 启动 + 播种 + 自检
node scripts/synthetic-stack/stack.ts status    # 逐项就绪情况
node scripts/synthetic-stack/stack.ts restart
node scripts/synthetic-stack/stack.ts stop      # 只停它自己启动的进程
node scripts/synthetic-stack/stack.ts destroy   # 再删除隔离 cluster
node scripts/synthetic-stack/stack.ts desktop           # 打印桌面客户端所需环境
node scripts/synthetic-stack/stack.ts packaged-profile  # 写入并打印打包态 userData 配置路径
```

| 能证明 | 不能证明 |
| --- | --- |
| 本机可重复启动/停止/重启；`/ready` 五项全 ok；登录→查询→复制在真实 PG 内容上跑通；端口占用 fail-closed 且给出可定位原因 | 真实飞书身份、真实客户数据、生产拓扑、Windows 实机 |
| 停止只处理它自己记录并校验过启动签名的进程；从不连接或清理用户已有的 PostgreSQL 实例 | 其他程序或用户自己启动的服务 |

数据与状态都在 `~/.customer-agent-synthetic-stack/`（`CUSTOMER_AGENT_STACK_ROOT` 可覆盖），日志在同目录 `logs/`。首次 `start` 会初始化 cluster 并播种；重复 `start` 复用已发布的当前版本，不会每次新增 release。

双击 `启动客服Agent.command` 会先执行 `stack.ts start`，再用 `stack.ts desktop` 解析出的 origin 启动 Electron 客户端。

桌面客户端消费的唯一配置来源：开发态读 `CUSTOMER_AGENT_DESKTOP_API_ORIGIN` / `CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN`，打包态读应用自身 userData 下的 `synthetic-stack.json`（由 `stack.ts start` / `desktop` / `packaged-profile` 写入）。两者都只接受精确 loopback origin，打包态完全忽略环境变量；文件缺失或非法时打包态 fail-closed 退出，不退回离线 S0。

商品目录的唯一来源是 `apps/desktop/src/shared/synthetic-catalog.ts`；显示名与后端 `product_scope_refs` 是同一份记录。renderer 通过 `product:catalog` 只读 IPC 取得，不自行硬编码 id 或名称。

### 真实栈端到端

栈已运行时：

```bash
pnpm --filter @customer-agent/desktop build
pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/synthetic-stack.spec.ts
```

它在真实 API + 真实隔离 PG15 上跑 Electron 登录、读取目录、查询、复制、退出；仍不是人工观察，也不覆盖 Dock / Cmd+Tab / 中文输入 / 台前调度。

### M3 业务异常（自动化，不是人工验收）

栈已运行时：

```bash
node scripts/synthetic-stack/anomaly-check.ts
```

| 能证明 | 不能证明 |
| --- | --- |
| 会话撤销后 `/auth/me` 与 `/v1/search` 401，重新登录恢复 | 真实飞书过期、人工点退出 |
| 停 API 后不可达，`stack start` 后 `/ready` 200 | 真实网络分区、生产拓扑 |
| 暂停权威来源后搜索 503 fail-closed；恢复只能 `destroy` + `start` | 人工在 Query 里看到的红字文案。查询中 announce `source_gate` / `unavailable` 的 overlay 文案由 `tests/component/QueryApp.test.tsx` 覆盖，不是本命令 |
| 回退后桌面 `ProductSearch.copy` 对旧候选返回 `STALE`（`announce.allows()`） | 裸 `POST /v1/events/adoption` 拒绝旧 release；Mac 人工复制手感 |

人工注入命令：`stack.ts anomaly status|session-revoke|source-suspend <id>`。`source-suspend` 的 id 是 argv[4]。暂停后不得靠 `start` 重新播种恢复。

## FAQ P2 Query 接线

入口及实际能力限制见[资料导入开发说明](how-to-develop-content-intake.md#p2-桌面-query-合成入口)。定向验证：

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-query.test.ts tests/unit/content-intake-query-ipc.test.ts tests/unit/content-intake-usage.test.ts tests/unit/product-runtime-config.test.ts tests/component/QueryApp.test.tsx tests/component/QueryResultsPane.test.tsx
pnpm --filter @customer-agent/desktop build
pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/content-intake-query.spec.ts
```

前者验证 Main 资格、取消、超限与 renderer 告知/迟到结果；后者使用真实 Electron Main/preload、登录窗口和系统剪贴板，HTTP 为自有合成 wire。新 profile 的 Windows GUI、安装包和真实飞书未因此获得证据。


**核对 FAQ 的拆封条件。** 常规回归覆盖未拆封退款和已拆封退款。要单独复测这组用例，在仓库根目录运行以下命令。

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-query.test.ts -t 'FAQ applicability'
```

上述 Electron 用例在同一店铺分别提交「未拆封商品退款」和「已拆封，用后不适已就医，要求退款」。合成快照起初只有一条退款话术，适用条件是商品未拆封。核对未拆封问句能查到原文，已拆封问句显示空结果且可展开「联系话术师」。再加入一条仅适用于已拆封商品的登记话术，重新查询同一问句。每种状态都应只返回对应话术，复制所得文字应与发布原文一致。

问句未说明拆封状态，或者补充说明状态不确定时，核对界面保留适用说明与联系入口。提交「商品已拆封，想退货」，核对候选不会因为共用一个「货」字而显示发货话术。加入适用的「退货」话术后，核对相同问句能返回该话术。

在同一店铺有「怎么更换收货地址」的合成话术时，提交「会议室投影仪的灯泡怎么更换？」。界面应显示零条结果、没有复制按钮，并能展开「联系话术师」。随后提交「收货地址怎么更换？」，核对合成话术仍能命中。

### W5 候选与安装包联验

在 Node.js 24、项目锁定的 pnpm 和 PostgreSQL 15 环境运行。以下用例通过真实 Electron、loopback API 和临时 PG15 发布 FAQ 及两个名称相同的 SOP，核对发现前后回执数量、组名、点击首开和原请求恢复。

```sh
pnpm contracts:verify --profile=sopCandidates
pnpm build
CUSTOMER_AGENT_SOP_CANDIDATES_E2E=1 pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/sop-candidates-real-stack.spec.ts
```

在 macOS、Linux 或 Windows 的 WSL 运行 `pnpm dev:sop-candidates:synthetic`，默认使用有查询权的 `agent`。另起无权会话时追加 `--identity=roster-nogrant`。等待 `READY_SYNTHETIC_ONLY` 并核对 `identity`，在 `expiresAt` 前验收。换身份或重跑时，完全退出应用并停止旧宿主，再启动新宿主并使用新的专用目录。

NSIS 会卸载同应用的旧版本，另选目录也会触发。只在一次性 Windows VM 或确认无同应用安装的专用 Windows 环境运行向导。按 [W8](plans/2026-11-19-windows-customer-frontend-task-cards.md#w8--在同一个-windows-安装包验收) 核对 EXE 的 SHA-256 后安装，取消结束页的自动运行。把 `synthetic-stack.json` 复制到新目录 `$testDir`，在 Windows PowerShell 预检回环端口。

```powershell
$config = Get-Content -Raw -LiteralPath (Join-Path $testDir 'synthetic-stack.json') | ConvertFrom-Json
curl.exe --noproxy '*' --max-time 5 -s -o NUL -w '%{http_code}\n' "$($config.apiOrigin)/v1/auth/me"
curl.exe --noproxy '*' --max-time 5 -s -o NUL -w '%{http_code}\n' "$($config.identityOrigin)/authorize"
```

确认依次返回 `401` 和 `400`，再运行 `& $appExe "--user-data-dir=$testDir"`，其中 `$appExe` 指向安装后的应用。从狐狸打开 Query，未登录时提交「合成入口」。在独立窗口点「飞书登录」，经系统浏览器完成合成回跳后，核对原问句和焦点。

- `agent` 选择「合成示例店」，提交「合成入口」并核对 FAQ 和两个 SOP 候选。点击候选办理后，再查「洁面频次」核对原进度。并行开启同一模板时，重新提交「合成入口」并点击同组候选。
- `roster-nogrant` 登录后提交问句，应看到「查询权限或资料尚未就绪，请联系管理员核对。」

## FAQ 原生上传与报告

只使用 FAQ loopback 合成 profile；按以下入口验证上传生命周期与实际消费者：

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-upload.test.ts tests/unit/content-intake-native-files.test.ts tests/unit/content-intake-management.test.ts tests/unit/content-intake-management-ipc.test.ts tests/unit/product-http.test.ts tests/component/intake-management.test.tsx tests/component/intake-upload.test.tsx
node packages/content-intake/scripts/probe-issue-report.mjs
pnpm test:intake:desktop
```

上述默认使用 XLSX。CSV 的完整真实合成栈单独指定格式，不能用 XLSX 结果替代：

```sh
pnpm build
CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E=1 CUSTOMER_AGENT_INTAKE_PURPOSE_RUNTIME=1 CUSTOMER_AGENT_INTAKE_INPUT_FORMAT=csv pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/content-intake-real-stack.spec.ts
```

CSV 用例保留 BOM、逗号、引号及多行正文原字节，回读 `CSV!H3` 的 Excel 报告，再修订、确认发布并由另一普通客服复制相同正文。当前 Mac 开发构建的两格式结果见[CSV 接入证据](../evidence/qa/intake-csv-runtime/README.md)。

原生文件选择、报告保存与发布二次确认由 Main 拥有。单元测试覆盖有界文件/报告、停止等待、迟到响应、取消不提交、会话失效与原操作恢复；[实际 Electron 上传测试](../apps/desktop/tests/e2e/content-intake-real-stack.spec.ts)从选择工作簿、阻断报告落盘回读、整批更正与修订，贯穿来源确认、人工质量检查、原生取消/确认直发，再换另一普通客服查询并通过系统剪贴板复制。新候选为 `direct-v1`，没有 review HTTP 请求；测试读取实际数据库，验证审批绑定和审批事实均为0，发布由直发政策记录。原生文件选择和确认响应使用受控替身，文件、HTTP、PostgreSQL 15、Main/preload 与系统剪贴板实际执行；不计作真人点击 macOS 原生对话框、Windows GUI 或真实飞书验收。报告预算 probe 只证明其记录的合成规模，不能将实测最大样例冒充所有可能 XLSX 的数学上界。跨边界改动仍须运行根 lint/typecheck/test/build。

## FAQ Mac 安装副本合成验收

先按[打包约束](reference-packaging-and-signing.md)运行 `pnpm package:mac:local`，从实际 DMG/ZIP 解包到专用目录，核对副本与构建 app.asar 摘要，不覆盖已安装应用。既有完整场景可显式选择该副本：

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

五个测试文件共八个场景（上传、权限、四域、回退、店铺）共用 [安装/开发测试启动入口](../apps/desktop/tests/support/intake-electron.ts)。它为自有 userData 以 `0600` 和禁止覆盖方式写 `synthetic-stack.json`，用打包态文件 profile 接到一次性回环 HTTP/PG15，故意把开发环境地址置为不可用，并校验版本、`isPackaged`、实际 executable 与 userData；每个安装场景保存身份及原生显示器几何。没有指定 executable 时沿用既有开发态场景；显式指定空值、相对路径或无效文件则拒绝，不能悄悄改测开发构建。初始化失败由入口关闭自有 Electron，成功后仍由原测试清理应用、PG 和临时目录。解析器属于 API 子进程，不宣称在桌面包内。文件/确认框仍用受控响应；真人 OS 验收、Windows、签名/公证及真实资料另验。

本轮另有 CUA 操作真实文件选择与取消/确认系统框的窄探针，最终取消零写入、确认一条发布；这是工具操作的实机证据，不是非开发维护者的人工作业验收。产物、命令、首次路径别名断言失败和不明输入记录见[Mac 包证据](../evidence/qa/intake-mac-package/README.md)。CSV 已在本次重新生成的 0.3.26 本地未签名包中完成独立副本实际闭环，见[CSV 安装副本证据](../evidence/qa/intake-csv-runtime/README.md)。运行上面的副本命令时再显式设置 `CUSTOMER_AGENT_INTAKE_INPUT_FORMAT=csv`；不指定时仍为 XLSX。新 CSV 包的文件/确认框使用受控响应，不继承旧包的 CUA 或人工作业结论。 后续 UI 修正版包已按上述统一入口通过权限、四域、店铺和回退7项，CSV紧凑高度场景另1项通过；[证据](../evidence/qa/intake-ui-mac-package-20261009/README.md)保留标准尺寸未通过和设备PARTIAL。`CUSTOMER_AGENT_INTAKE_INPUT_FORMAT=csv`只控制主上传用例，不把其他场景的XLSX准备改成CSV。


当前显示环境已能容纳 1180×760：本地提交 `332119e` 重新生成的 0.3.26 DMG 解包副本，以未改动的原版标准尺寸 CSV 测试 1/1 和其余四文件 7/7 完成[Mac 标准尺寸安装态合成补证](../evidence/qa/intake-standard-mac-package-20261009/README.md)。此前 960×600 环境下的失败记录仍保留；新结果只证明自动化合成场景，原生框响应仍由测试控制。

## FAQ 统一工作台

`pnpm test:intake:desktop` 包含原上传/回退/权限配置/店铺目录、[四域工作台测试](../apps/desktop/tests/e2e/content-intake-workspace-real-stack.spec.ts)，以及统一工作台的 denied、跨窗口退出和账号管理旅程。实际受限 HTTP/PG15 先发布资料，Electron 的话术库按产品/活动/售前/售后归类读取同一产物；系统同步展示相同发布版本，撤权后刷新清空正文。仅审核管理员只得到账号能力，可完成 list/create/reset/disable 且看不到授权入口。账号验收覆盖口令明确未写入后的重试，以及服务端写入后响应丢失时仅查询原回执，并用新旧口令验证实际登录结果。仅查询管理员不能打开设置或调用账号命令。Dashboard 刷新不能破坏 Query 的既有合法复制资格，禁止走旧公告/内容/话术/SOP适配器。原上传和权限测试还验证跨导航保留未提交输入及预览。完整截图保存在 ignored `.gstack/intake-workspace/`；光暗和最小窗口证据不替代办公 Windows 与人工系统窗验收。

目录只表示当前店铺、商品、场景条件下可读内容。无条件维度只读通用内容，不能据此声称全库同步。定向边界测试：

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-catalog.test.ts tests/unit/content-intake-catalog-ipc.test.ts tests/component/intake-library.test.tsx tests/component/intake-dashboard-shell.test.tsx
```

本次证据、命令、跳过项及已知预算失败见[统一工作台记录](../evidence/qa/intake-unified-workspace/README.md)。


## FAQ 纠正回退

`pnpm test:intake:desktop` 同时运行原生上传闭环和[纠正回退测试](../apps/desktop/tests/e2e/content-intake-rollback-real-stack.spec.ts)。回退用例先经实际上传、来源确认和人工质量检查直发两版，再从工作台预览上一版全部影响，由 Main 原生二次确认：取消时发布数不变，确认后创建新 release；另一普通客服查询、比对并复制历史原文。测试检查未发起任何 review HTTP 请求、数据库审批绑定和审批事实均为0；光暗截图在 `.gstack/intake-synthetic/rollback-*`，等待主题过渡完成且核对无页面横向溢出。原生对话框仍用受控响应，不声称真人 OS 点击或跨平台 GUI 验收。

定向验证：

```sh
pnpm --filter @customer-agent/desktop exec vitest run tests/unit/content-intake-rollback.test.ts tests/component/intake-rollback.test.tsx tests/unit/content-intake-management.test.ts
pnpm --filter @customer-agent/api test:intake:transactions
pnpm test:db:integration
```

回退只允许当前目录的上一已发布版本，仍须全部实际变化范围的当前资格、来源/内容有效性和基线校验；权限不足走正常纠正候选。新直发无需人工审批，但保留人工质量检查与确认。未知直发只能查询回执或重试原已确认输入，不能换计划；旧协议未知发布/回退只能查原回执，不能重编码为确认直发。混合目录中的旧审批内容仍按其历史政策验证，审批或来源失效不得借直发恢复。上述均为合成证据，不代表真实飞书、Windows GUI、生产装配或正式运行 ACL 已放行。

### SOP 后继合同接收后的合成回归

先运行 `pnpm build:services` 生成当前服务依赖产物，无需构建桌面。然后在仓库根执行：

```sh
pnpm --filter @customer-agent/api test:integration:sop
```

该命令明确运行 trusted-stage、media-delivery、row-deletion-candidate、media-capacity 和 pipeline-publication 五个专项，显式开启 `CUSTOMER_AGENT_API_PG15_INTEGRATION=1` 与 `CUSTOMER_AGENT_API_SOP_PG15_INTEGRATION=1`，使用单 worker 串行执行。既有 API `test:integration` 在构建及原有集成测试后调用同一命令，PR 数据库 lane 和 main CI 沿用该入口。SOP 测试、解析包、intake 实现与 API 脚本的改动都会选择该数据库 lane，避免只改测试时再次漏跑。

前四组按 `generatedMigrationCatalogue` 的当前完整清单断言迁移数量，并保留数据库物理状态校验；发布投影组验证实体与投影的原子写入、重放和不可变性。全部资料、身份、PG 集群和存储均为测试自建。实验 reader 仍显式注入，测试通过不代表生产 HTTP/Main 装配已开放。
