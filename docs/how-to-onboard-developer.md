# 接手开发指南

本指南面向接手客服 Agent 的开发人员。先跑通合成查询，再按一个小改动熟悉代码和验证入口。

准备独立接管仓库、发布和运维时，按[开发与运维交接验收](how-to-verify-developer-handover.md)核对资源归属、备份恢复和接手实操。

**交接评估 · 可写。** 本次核对的产品仓基线为 `d003cda1`，桌面版本为 `0.3.44`。已从 GitHub 新检出并实测 Mac 合成查询。查询改动示例也经过内存验证。杭州装机与运行版本见[验收记录](#验收记录)，发布和权限交接见[待确认问题与交接责任](#待确认问题与交接责任)。

下文用**事实**标记源码、维护文档或实测直接支持的结论。**推断**说明基于这些证据作出的建议。**待确认**需要接手时核对当前记录或指定负责人。

## 产品功能和为什么这样设计

**事实。** 客服 Agent 是 Menokin 试点的客服辅助工具。坐席用浮窗查询话术并作人工选择。获授权的人员维护发布内容和使用范围。登录、业务授权、资料审核与发布分别有各自的结果。复制成功仅表示内容进入剪贴板。产品范围见[项目章程](../PROJECT_CHARTER.md)，交互规则见[产品设计](../DESIGN.md)。

| 功能 | 为什么做 | 入口与数据流 | 怎么验证 |
| --- | --- | --- | --- |
| 浮窗查询与复制 | 让坐席在原工作窗口旁找到可用话术，保留人工选择和发送 | 狐狸头打开 Query。S0 由 [QueryApp](../apps/desktop/src/renderer/QueryApp.tsx) 调用本机检索和合成 fixture，最多返回三条原文。正式配置下由 Main 根据会话和适用范围取得结果，复制仍受有效资格和复制句柄约束。 | 跑[本地首跑](#本地首跑)。要核对复制反馈和窗口收起，按[桌面验证指南](how-to-verify-desktop.md)选择对应合成用例。 |
| 登录、权限和账号设置 | 身份证明、业务权限和账号运营各有自己的边界，离职、撤权和会话到期可以及时收口 | [登录窗](../apps/desktop/src/renderer/LoginApp.tsx) 经窄 preload 到 [Main 会话](../apps/desktop/src/main/product-session.ts)，再访问身份服务和 API。权限与账号在工作台「设置」的两个页签中。服务端对每项命令重新核对资格。 | 用隔离合成身份测试。登录验收看会话从未登录变为已登录。权限验收还要分别核对有权、无权和撤权后的结果。见[资料页与设置页](reference-intake-pages.md)和[桌面验证指南](how-to-verify-desktop.md)。 |
| 内容库与发布版本 | 让坐席读取当前获准使用的发布内容，避免旧快照继续显示 | 工作台按当前店铺、条件和资格读取话术目录。发布版本、有效期或会话变化会使旧结果失效。FAQ Query 与内容库各自持有选择和资格。 | 用合成发布前后的版本核对目录，退出或撤权后检查正文是否收回。见[桌面查询与工作台装配](reference-project-architecture.md#桌面查询与工作台装配)。 |
| 资料审核与发布 | 在话术可查询前核对来源、材料和质量，留下可查的发布结果 | 工作台「资料审核」选择来源与材料，经 Main、API、worker 和 PostgreSQL 形成审核候选。具备资格的人完成核对和发布确认，坐席使用已发布目录。 | 在隔离合成环境跑上传、校验、审核和发布，再用坐席合成身份查询。见[资料导入开发说明](how-to-develop-content-intake.md)。 |
| SOP 查询 | 把需要逐步判断的场景交给有顺序的流程，减少坐席从孤立话术推断下一步 | Query 按实际 profile 与资格显示 SOP 入口。SOP 结果由独立流程和合同承载。工作台入口随 profile、能力开关和权限显示。 | 用合成流程分别核对命中入口、跳步骤和无权状态。见[SOP 查询验证](how-to-verify-sop-query.md)与[桌面 SOP 验证](how-to-verify-sop-query-desktop.md)。 |

**推断。** 接手时先选一个明确的运行模式再追问题。S0、FAQ 合成和正式配置的入口相似，检索实现、会话和数据来源有差异。定位从对应 profile 的装配入口开始。 [环境边界](explanation-environment-boundaries.md)

## 架构和关键目录

S0 查询从 Query 进入 renderer 内的合成检索。联调和产品会话走 renderer、白名单 preload、Electron Main 和 HTTP 服务。Windows 上的 WSL 承载远端 API、身份服务和 PostgreSQL，数据库连接由后端持有。完整目录和依赖方向见[架构参考](reference-project-architecture.md)。

| 目录 | 负责什么 | 常见修改 |
| --- | --- | --- |
| [apps/desktop/src/renderer/](../apps/desktop/src/renderer/) | 狐狸、Query、登录窗、SOP 和工作台的 UI 与页面状态 | 标签、结果卡、空态、合成演示。 |
| [apps/desktop/src/preload/](../apps/desktop/src/preload/) | 各窗口对应的类型化白名单能力 | 按已有权限边界为某一窗口接入明确的动作。 |
| [apps/desktop/src/main/](../apps/desktop/src/main/) | Electron 原生窗口、IPC 门禁、产品会话、远端调用、配置及恢复 | 窗口生命周期、登录、查询适配和文件选择。 |
| [apps/desktop/src/shared/](../apps/desktop/src/shared/) | 跨边界数据类型、校验、几何及纯状态函数 | 修改共享合同前同时核对生产者和调用方。 |
| [apps/api/](../apps/api/) | HTTP、身份与授权、目录和资料事务、worker 装配 | 路由、权限判定和远端处理流程。 |
| [packages/contracts/](../packages/contracts/)、[packages/unified-contracts/](../packages/unified-contracts/)、[packages/database/](../packages/database/) | API 合同与生成物、统一协议、PostgreSQL 迁移 | 按对应维护源更新合同及迁移，连同消费方和验证一起改。 |
| [docs/](./)、[evidence/qa/](../evidence/qa/) | 维护说明、计划与带版本的工程证据 | 操作命令和故障入口写进维护文档，验证以版本和环境为准。 |

GitHub 产品仓保存代码、测试和实现证据。立项仓保存批准范围和阶段记录。跨仓合同通过版本化快照接入。桌面 renderer 保持 sandbox 和 context isolation，原生能力经窄 preload 申请。 [文档与交接规则](reference-document-lifecycle.md) · [工程工作流](reference-engineering-workflow.md)

## 本地首跑

在 Mac 上执行。首次运行用 S0 合成数据。每步成功后再继续。

### 1. 新检出并确认基线

在准备放代码的目录运行：

```sh
git clone --single-branch --branch main https://github.com/tyuanww/customer-agent-prototype.git
cd customer-agent-prototype
git status --short --branch
git rev-parse --short HEAD
```

**预期。** 新检出在 `main`，没有工作区改动。此次验收固定在 `d003cda1`。接手时若主干已前进，记录实际 SHA 并重走验证。

**失败怎么查。** 克隆提示授权错误时，先核对 GitHub 仓库权限和组织登录。仓库地址沿用 `origin`。凭据从既有渠道申请。

### 2. 安装锁定依赖和 Electron

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm electron:install
pnpm --filter @customer-agent/desktop exec electron --version
```

**预期。** Node 为 `24.x`，pnpm 为 `11.19.0`。两个安装命令退出 0，Electron 输出版本号。`pnpm-lock.yaml` 保持原样。

**失败怎么查。** 从终端确认工作目录位于仓根。Node 或 pnpm 版本错时，先切到锁定版本。看到 Electron 未安装时重跑 `pnpm electron:install`。网络证书或私有仓库授权按[首次运行教程](tutorial-first-run.md)处理。可用入口通过 `pnpm help:dev` 查询。

### 3. 选择 S0 配置并启动

在新开的终端进入仓根。如果之前设置过产品连接，先清掉这次 shell 中的桌面 profile 变量。

```sh
unset CUSTOMER_AGENT_DESKTOP_API_ORIGIN CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN
unset CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE CUSTOMER_AGENT_DESKTOP_SOP_QUERY
unset CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET CUSTOMER_AGENT_DESKTOP_SOP_CANDIDATE_CONTRACT_SET
pnpm dev
```

**预期。** contracts runtime 构建完成。Electron main、preload 和 renderer 依次就绪。终端显示本地 Vite 地址 `http://127.0.0.1:5173/`，桌面显示狐狸头。S0 使用编译期合成 fixture。

**失败怎么查。** 从运行 `pnpm dev` 的终端找第一条错误。Mac 可以用 `lsof -nP -iTCP:5173 -sTCP:LISTEN` 查端口占用。确认进程归属后再处理。启动停在编译阶段时，可用 `pnpm --filter @customer-agent/desktop build` 单独暴露构建错误，再重跑 `pnpm dev`。 [开发端口说明](how-to-development-ports.md)

### 4. 走一次合成查询

单击狐狸头，打开查询窗口。输入 `澄芽氨基酸洁面怎么用`，按 Enter。

**预期。** 出现三张合成话术卡。首条显示「精确问法」，正文包含「澄芽氨基酸洁面乳」。需要核对复制时，按[首次运行教程](tutorial-first-run.md)核对剪贴板原文和「已复制」反馈。

**失败怎么查。** 先用这条已知问法区分样本问题和启动问题。再检查当前 profile。S0 路径核对合成 fixture 和检索单测。已连接服务的路径先看会话、店铺、适用条件和发布版本。复验完毕后，在开发终端按 Ctrl+C 停止本次进程。

## 二次开发示例 · 给 S0 新增一条合成问法

目标是让「澄芽氨基酸洁面乳早晨怎么用」精确命中 `syn-prod-001`。改动只涉及本地合成问法及其回归测试。现有原文、适用范围、有效期和复制行为继续沿用。

### 1. 建立独立工作区

从主仓执行。以下名称用于这次练习。已有同名分支时另选一个名字。

```sh
git fetch origin main
mkdir -p "$HOME/.codex/worktrees/s0-query-phrase"
git worktree add -b codex/s0-query-phrase \
  "$HOME/.codex/worktrees/s0-query-phrase/customer-agent-prototype" origin/main
cd "$HOME/.codex/worktrees/s0-query-phrase/customer-agent-prototype"
pnpm install --frozen-lockfile
pnpm --filter @customer-agent/contracts build:runtime
git status --short --branch
```

**预期。** 位于练习工作树及 `codex/s0-query-phrase`，已有工作区的修改仍在原处。需要体验改后的桌面时，在该工作树按首跑步骤准备 Electron。

**失败怎么查。** 用 `git worktree list` 看分支占用。如果本项目的另一个预览正在使用 `5173`，先回到它的启动终端停止预览，再启动练习工作树。

### 2. 添加问法和回归用例

在 [synthetic-scripts.ts](../apps/desktop/src/renderer/data/synthetic-scripts.ts) 里找到 `scriptId: 'syn-prod-001'`。把 `澄芽氨基酸洁面乳早晨怎么用` 追加到该条的 `questionVariants`。保留 `answerText`、ID 和有效期。

在 [search-service.test.ts](../apps/desktop/tests/unit/search-service.test.ts) 的 `describe('searchScripts', ...)` 里添加一个用例。使用该文件现有的 `DEMO_NOW`。以新问法调用 `searchScripts`，断言：

- 返回 `hit`。
- 第一项的 `scriptId` 为 `syn-prod-001`，`matchKind` 为 `exact`。
- 第一项的 `answerText` 与原 fixture 一致。

**预期。** 新问法显示「精确问法」，当前原文不变。Query 的 S0 分支使用 [search-service.ts](../apps/desktop/src/renderer/features/search/search-service.ts)，此改动无需改正式索引、API、数据库或 preload。

**失败怎么查。** 若仍是「相似」命中，核对改动是否在 `syn-prod-001` 的 `questionVariants`。若首条命中另一份话术，查重复问法和 fixture 有效期。保留冻结回归用例的期望值，先查改变排序的原因。

### 3. 验证，再决定保留改动还是回滚

```sh
pnpm --filter @customer-agent/desktop exec vitest run \
  tests/unit/search-service.test.ts \
  tests/unit/synthetic-development-baseline.test.ts \
  tests/unit/synthetic-content-boundary.test.ts
git diff --check
git diff --stat
```

**预期。** 检索、冻结基线和合成内容边界通过。通过 `pnpm dev` 试新问法和首跑问法，核对旧问法仍可用。提交前按[工程工作流](reference-engineering-workflow.md#51-变更路径验证计划)运行 `pnpm verify:changed`，用计划选中相应检查。

**失败怎么查。** 先看失败用例中的实际命中 ID、类型和状态。若合成内容边界失败，核对是否引入了真实资料或变更原文。若运行时和测试结果不同，确认启动的是本次工作树的 S0。

**回滚。** 先看 `git diff --` 下列两个文件。如果是自己的练习工作区，且确认未提交差异都属于这次练习，再执行：

```sh
git restore -- apps/desktop/src/renderer/data/synthetic-scripts.ts \
  apps/desktop/tests/unit/search-service.test.ts
git status --short --branch
```

已经进入共享历史的改动按项目 Git 权限和评审流程回退。保留他人的未提交改动。

## 环境、权限与交付

| 环境 | 适用任务 | 数据和连接边界 |
| --- | --- | --- |
| Mac S0 | 首跑、浮窗、查询和多数界面回归 | `pnpm dev` 默认读仓内合成 fixture。Vite 走本地回环端口。 |
| Mac 独立合成联调 | 登录、自助设置、资料、权限与 API 开发 | `pnpm dev:intake:synthetic` 启动临时合成 HTTP 服务和独立 PostgreSQL 15。按终端的 READY 输出用专用 userData 启动桌面。验证结束退出宿主，核对清理。 |
| 杭州 Windows / WSL 测试 | 跨机登录、Windows 客户端测试、设备与安装验证 | Windows 跑客户端。WSL 独立测试栈通常用 API `43180` 和身份 `43181`，测试期之外停止。Mac 也可通过受控转发连 WSL 的临时合成 API 和身份服务。 |
| 杭州 WSL 正式环境 | 获批的试点使用和受控发布 | 生产 API 与身份服务的 WSL 回环端口分别为 `43115`、`43116`。数据库由后端通过 WSL 内的 Unix socket 访问。正式客户端按批准的 HTTPS profile 登录。 |

端口、数据目录和 profile 的对应规则查[开发端口](how-to-development-ports.md)与[发布目录](reference-runtime-ports-and-release-layout.md)。开发者从 GitHub 检出代码。测试和正式使用不同的服务及数据目录。测试账号、远端访问和部署权限由相应负责人经授权渠道提供。文档只记录申请入口及职责，凭据留在既有管理渠道。

提交、push、PR、合并与部署依项目当前授权执行。用完整 Git SHA 核对 WSL release 与 Windows `resources/build-identity.json`，同一个桌面版本号可对应多次构建。正式切换使用候选对应的备份恢复预演、租户报告和发布预检。 [生产发布与回滚](how-to-deploy-production-release.md) · [远端开发与交付](how-to-remote-development-and-deployment.md) · [打包与签名](reference-packaging-and-signing.md)

## 故障排查

先记录 Git SHA、运行环境、启动命令，以及去掉敏感内容后的首个错误。复现时使用合成问法。

| 症状 | 先看哪里和运行什么 | 预期与下一步 |
| --- | --- | --- |
| 命令缺失或报 Node 版本错误 | 当前终端运行 `git rev-parse --show-toplevel`、`node --version`、`pnpm --version`、`pnpm help:dev`。 | 仓根正确、Node 24.x、pnpm 11.19.0。版本异常时先修本机工具链，再判断项目故障。 |
| 狐狸头没有出现 | 看 `pnpm dev` 终端的第一条构建或 Electron 错误。运行 `pnpm --filter @customer-agent/desktop exec electron --version` 和 `lsof -nP -iTCP:5173 -sTCP:LISTEN`。 | Electron 版本可读，`5173` 由当前预览占用。缺运行时重跑 `pnpm electron:install`。主进程构建卡住时，单独运行 `pnpm --filter @customer-agent/desktop build` 定位。 |
| 查询为空或结果不对 | 先用首跑的已知合成问法。S0 运行[示例的检索测试](#3-验证再决定保留改动还是回滚)。产品或合成联调先核对是否已登录、当前店铺、适用条件及发布版本。 | S0 已知问法应返回三条。资格或内容版本异常时按[检索失败说明](reference-desktop-retrieval.md#失败)继续查。已有发布现场先核对状态，再考虑重启合成环境。 |
| 登录页打开后卡住 | 确认 API 和身份 origin 属于同一测试 profile。固定 WSL 测试栈运行时，在 WSL 执行 `curl -fsS --max-time 5 http://127.0.0.1:43180/ready`。临时合成宿主看它的 READY 记录，然后核对 Mac 回环转发。 | 测试 API 就绪后，再核对身份回调和会话交换。合成主持有的身份与正式账号分开。若只是 S0 首跑，回到合成查询验收。 |
| 测试服务进程在，但 API 未就绪 | 由有读权限的人在 WSL 查看 `systemctl is-active customer-agent-test-stack.service` 和 `journalctl -u customer-agent-test-stack.service -n 80 --no-pager`。按所属环境核对 `/health` 与 `/ready`。 | `/health` 看进程存活，`/ready` 看依赖。测试结束时 unit 停止属正常。若正在做测试，按日志先查 socket、迁移和对象目录。正式服务排查步骤由[远端运维说明](how-to-remote-development-and-deployment.md)维护。 |

Mac 开发日志首先看启动终端。临时合成宿主日志在它自己的终端，测试报告与快照路径以相应运行的输出为准。当前配置和排查证据在授权范围内共享。 [API 启动配置](reference-api-runtime-config.md) · [如何验证桌面](how-to-verify-desktop.md)

## 验收记录

**交接结论为可写。** 干净检出、首跑、实际二次开发路径及对应测试都具备可复核依据。Mac 首跑与二次开发记录绑定产品仓 `d003cda15fdccfd2940947ed7b40952c35db13d5` 和 2026-12-08 的 Mac 环境。

| 检查 | 操作和实际结果 |
| --- | --- |
| 新检出与依赖 | 从远端单分支检出 `main`，检出后 `git status --porcelain` 无输出。Node `24.19.0`、pnpm `11.19.0`。`pnpm install --frozen-lockfile` 和 `pnpm electron:install` 均退出 0，Electron 版本为 `43.4.0`。 |
| 首跑合成查询 | 使用一次性 Electron userData 自动操作 `pnpm dev` 的实际窗口。单击狐狸头并提交首跑问法，看到三张合成卡，第一张标出「精确问法」。首次观察在构建阶段超时，单独运行桌面构建通过后重跑 `pnpm dev` 通过。复验结束关闭 Electron 和开发进程。 |
| 二次开发示例 | 用真实 `searchScripts` 对内存中的 fixture 副本验证。新问法原为 `similar`，增加问法后变为 `exact`，首条 ID 为 `syn-prod-001`，原文未变。50 条冻结基线的状态和首条命中检查均通过。 |
| 相关单测 | 在新检出运行示例列出的 Vitest 命令。检索 30 条、冻结基线 52 条、合成内容边界 1 条，共 83 条通过。 |
| 跨机联调已有证据 | 2026-12-08，Mac `d003cda1` 经 SSH 回环转发连接杭州 WSL `90ab04bd` 临时合成宿主。Electron 从未登录变为已登录。证据覆盖合成身份回调和会话交换。既有杭州分层验证入口见 [证据索引](../evidence/qa/content-intake-p2-hangzhou/README.md)。 |
| 杭州版本回读 | 2026-12-09，WSL 正式 API 指向 `90ab04bd`，正式服务为 `active`，`43115/ready` 返回 HTTP 200。WSL 测试指针也为 `90ab04bd`，测试服务为 `inactive`。Windows 正式装机标记为 `daa1d9f5`，保留的回退副本标记为 `a297ffbc`。标准 WSL 发布目录未发现 `d003cda1`。 |
| 候选 CI 与 Windows 安装器 | `d003cda1` 主干 CI 通过。Windows job 核对了安装器和主程序元数据及构建身份。已下载 CI 归档并核对 SHA-256。归档内唯一的未签名安装器 SHA-256 为 `0ba9b6f0412840e94e3f9b0872bd24a4558594fc71c1cb8b1ff9d92b074e812a`。CI 归档将于 2026-12-15 15:54（UTC+8）到期。杭州该候选的设备安装和业务验证仍待执行。 [CI 运行记录](https://github.com/tyuanww/customer-agent-prototype/actions/runs/48013865563) |
| 指南和入口 | `pnpm docs:check` 通过，校验仓内链接、锚点和流程入口。`git diff --check` 与新指南的空白检查均通过。 |

## 待确认问题与交接责任

| 事项 | 现状与风险 | 建议负责人 | 下一步 |
| --- | --- | --- | --- |
| 接手人的仓库权限与首个任务 | 接手人姓名、读写权限及任务范围待确认。FAQ/SOP 交付计划仍是 `ROUGH` 草稿。 | 项目负责人、接手开发者 | 确认交付计划的有效版本和获批范围。由接手者从新检出完成首跑和合成问法练习。 |
| WSL 测试权限与配置渠道 | 本次跨机登录证据来自临时合成宿主。固定测试账号的申请人、开启服务的操作者和接手后的使用窗口待确认。 | 杭州 WSL 维护人、测试负责人 | 确认访问方式及所属环境。按约定启停独立测试服务并留存端口与就绪证据。 |
| 杭州发布候选及回滚 | `d003cda1` 包含已合并的 FAQ 弱命中过滤和转人工提示（`#251`）及坐席密码管理与恢复（`#247`）。相对 WSL 当前 `90ab04bd`，候选没有新增数据库迁移文件。候选对应的恢复预演、租户预检、发布窗口和回滚负责人待确认。 | 发布负责人、运维 | 获得测试部署授权后，在独立测试栈准备同 SHA 的后端和 Windows 测试客户端。准备正式发布时，按[生产发布步骤](how-to-deploy-production-release.md)出具候选的恢复证据，复核租户报告后执行预检。 |
| Windows 实机与业务验收 | 本次验收覆盖 Mac 首跑与跨机合成登录。杭州 Windows 候选装机、正式业务路径和回退启动待验证。 | QA、业务负责人 | 在隔离环境验收 FAQ 预期命中、弱命中提示、临时口令首登改密、自助改密及原操作回执。记录后端与客户端 SHA，再按批准范围安排正式环境复验。 |

开发验收由接手人独立完成合成查询、改动和验证。发布与运维接管按[交接验收](how-to-verify-developer-handover.md)记录结果。
