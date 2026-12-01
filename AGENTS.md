# 客服 Agent 产品实施仓开发约束

请用中文汇报执行结果，代码标识符可使用英文。

## 1. 指令定位与权威顺序

- 遵守宿主的指令优先级；全局、父目录与本仓规则在各自范围内共同适用，更深目录的规则只作用于对应子树。本文件不覆盖系统或开发者指令。用户明确的任务范围与限制优先于 Skill 默认流程。
- 本文件拥有仓库级执行方法；下述 SSOT 按领域拥有事实与合同，不是把某份文档的全部操作步骤套用到每项任务。阶段状态按章程和对应批准记录核对，不在这里复制动态完成状态。

本文件是仓库级工作入口，拥有稳定边界、模块职责和执行纪律；[工程工作流程](docs/reference-engineering-workflow.md) 统一拥有阶段顺序、Git 授权、Skill 路由、证据复用与任务交接方法。执行开发、交付或流程维护任务时读取该流程；同一上下文已读且文件未变时复用，不重新执行已完成步骤。不要把像素、动画时长、专项测试矩阵或具体部署操作复制到这里。

- 本仓是客服 Agent 的**产品实施仓**，目标覆盖正式开发、测试、打包与上线；`customer-agent-prototype` 只是历史目录名。Menokin 是当前唯一试点，桌面 v3 合成内容属于同一试点的 `PILOT-S0 · SYNTHETIC`，不是平行 Demo 项目。桌面合成验证不代表正式能力、真实数据接入或上线获准；也不能据此推断独立 API / 合同 / 数据库模块尚未开发。
- 首次处理本仓任务、上下文缺失或生命周期发生变化时，完整阅读 `PROJECT_CHARTER.md`；同一上下文已读且未变化时无需重复。以其作为仓库身份、仓间关系与生命周期模式的 SSOT。`ai-赋能立项` 只负责项目进度、批准范围和阶段门记录；两仓保持独立工作区与 Git 历史，不做跨仓运行时依赖。
- 首次修改桌面代码、交互或架构前，完整阅读 `DESIGN.md` 与 `DEVELOPMENT_BRIEF.md`；已读且未变化时复核受影响章节即可。纯解释、诊断、文档维护只读相关规则；API / 合同 / 数据库工作读取对应 `APPROVED` 计划与架构边界，涉及桌面交互或接入时再读桌面文档。不全面扫描无关文件。
- `DESIGN.md` 是产品、视觉和交互不变量的 SSOT；`DEVELOPMENT_BRIEF.md` 是桌面 v3 合成基线工程与验收边界的 SSOT；`docs/reference-project-architecture.md` 记录当前模块归属；`docs/how-to-verify-desktop.md` 记录分层验证方法。人类贡献入口是 [CONTRIBUTING.md](CONTRIBUTING.md)；未知 pnpm 脚本跑 `pnpm help:dev`。
- 发现用户要求、实现与上述文档冲突时，说明具体来源与影响。若当前授权足以明确解决，按授权推进并在范围内更新对应规则；若涉及未获批正式能力、安全门或实质歧义，只暂停依赖该决定的部分，继续独立且已授权的工作。不得用实现结果替代阶段批准。

### 1.1 任务范围、自主执行与完成标准

- “解释 / 检查 / 诊断 / 审查 / 只做计划”默认只读，以结论、证据、影响和建议完成，不自动修复。用户同时明确要求“修复 / 优化 / 实施 / 修改”时，完成指定范围内的修改和适度验证，不停在计划或能力说明。
- 已授权且范围明确的日常工作自主推进；常规实现选择、只读核验、范围内可逆修改不重复请求确认。只有缺少会实质影响结果的信息，或下一动作超出授权时才询问；询问时说明缺失信息或授权边界。请求批准前，完成所有已授权、必要且可独立推进的准备，提交具体完整的可审阅结果；不得因假设风险新增批准流程。
- 授权在同一任务中持续有效，可由一次明确指令同时覆盖多个动作；不要按工具调用次数重复索取授权。“继续”仅推进已授权范围。遇到真正阻塞时，报告证据、已完成部分及需要的下一步，不把未完成项写成完成。
- 用户中途的纠正、偏好、补充要求和状态问题默认用于调整当前任务；回答或处理后继续原目标，除非用户明确取消或替换。保留已完成成果和仍然有效的授权，不因中途答疑重新开始或搁置主任务。
- Skill、测试失败或顺手发现的问题不自动扩大任务范围。只读任务不因发现可修问题而转为实施；实施任务完成本次授权的整体目标及必要验证后停止。整体目标包含多阶段时，沿依赖继续下一已授权阶段，仅暂停尚未获批或被其阻塞的步骤，并继续其他已授权的独立工作；不得自行增加全仓重构、发布或未授权阶段。

## 2. 不可破坏的产品与安全边界

- **桌面 S0 合成模式及未获批真实数据的开发 / 测试链路**只使用合成 fixture。不得读取或提交真实飞书 / 客户数据及其内部 URL、凭证或 token；公开技术文档链接与合成本地测试地址不在此禁令内。Menokin 企业工作簿只允许在仓外受控证据流程中只读提取结构与聚合；不得把原文、订单、图片、批次、员工、快递或竞品评价写入仓库或未获批运行链路。
- PostgreSQL、OAuth、线上 API、埋点和正式数据按各自获批计划、Ddev、合同和安全门进入独立模块；已有开发 / 测试实现不代表真实运行接入已放行，也不应被误判为全仓禁止后端。不得在当前 renderer 中临时直连。外部模型、自动学习和自动发送继续按专项批准管理。
- 复制成功只表示“已复制”，不得推断或暗示已发送、已采纳、回答正确或问题已解决。
- Electron renderer 不得获得 Node.js 权限；所有窗口保持 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`。
- Fox / Query renderer 只能通过类型化、白名单 preload API 请求原生能力，并按能力施加 sender / role / 必要时 main-frame 门禁。Dashboard 仅允许独立 `dashboard.ts` preload：话术库只读（`dashboard:wording-list`，`list().matchesLease`）、内容会话/解析/发布/取消（`dashboard:content-session` / `content-parse` / `content-publish` / `content-cancel-in-flight`；没有独立 `content-import`）、退出登录（`dashboard:logout`：无参数，主帧门禁，Main 撤销会话并经 `product:session-changed` 同步各窗口，不回传 token）、话术优化待办 list/start/close（`dashboard:iteration-*`）、ops-loop（`dashboardOps`：`dashboard:ops-retrieval` / `ops-sop-*` / `ops-script-delete` / `ops-software` / `ops-software-open`；没有 `scriptPatch`）。`product:session-changed` 同时发给 query 与 dashboard。Query 的 `product:inaccuracy-report` 只挂 overlay preload，不进 Dashboard。管理员发布在 Main 里 `publishDraft`：内部 import 等到 staged 后走 `POST /v1/content/publish`，并把四库 delta 写入已有 `Announcement.summary`，不调用 completeSignedInReview，不打 43112 合成三连。组织审核在飞书。不得挂 overlay 的 search / login / copy。未来正式只读 adapter 必须单独评审，禁止通用 `send/on/invoke`、任意 channel、任意窗口控制和文件系统能力。走旧 `productSearch` 的 Query 在可用 `productAnnounce` 时，每次查询前都调用 `refreshAnnounce`。Fox 只读 `productAnnounce.unread`。使用旧公告链路的 Query 订阅 `productAnnounce.onContentUpdated` 并调用 `markRead`。`releaseId` 变了走独立 `content-updated`（`PRODUCT_ANNOUNCE_CONTENT_UPDATED`），禁止因此 `setResults([])`；真正失效才走 `PRODUCT_ANNOUNCE_INVALIDATED`。未读用 origin-keyed `product-last-seen.<id>.json`（userId+domain，0o600）；IPC 不得带 userId；ACK / `client_sync_state` 禁止写 last_seen。Fox 只读紫点投影，不 refresh、不 mark-read。Dashboard 话术库优先 announce 内存 snapshot（`matchesLease`），没有 snapshot 才回退磁盘 hydrate / 本机检索索引。管理员下架走 `dashboardOps.scriptDelete`，进入 `pending_review` 草稿，不能跳过 dual-review；没有 renderer `scriptPatch`。没有产品会话时工作台用空态，写一句何时会有数据，不得发明 fixture 数字，不写「未接入」。概览对已开的不准待办展示去重样本查询数，不是 24h/7d 窗口计数。当前 hydrate 新于待办且相关稿仍在目录时提示「已有新发布 / 可关单」，不自动关。过敏步骤（title 或 body 含「过敏」）的 body 必须同时含「停手」和「确认」，否则不能导入或 PATCH。`POST /v1/content/publish` 仍是一期 owner-only；话术师发产品/活动的 OpenAPI 1.15.0 已在立项仓 export，尚未 intake。安装包自动更新未做；软件目录禁止 `latest.yml`。本机未签名包用 `pnpm package:mac:local`，勾选见 `docs/how-to-macos-packaged-product-remote.md`。打包与签名的完整边界（macOS 签名 + 公证门禁、Windows / Linux 只有未签名）见 `docs/reference-packaging-and-signing.md`。
- commit、push、创建 PR、merge、deploy 分别需要用户对当前变更明确授权；前一阶段的授权不得自动扩大到下一阶段；已明确覆盖的动作无需再次确认。发布 / 外发、向他人发送消息、凭据处理和重要数据删除同样需要相应明确授权，不由 Skill 默认步骤或“测试通过”代替。

FAQ P2 使用显式 loopback 合成配置 `contentIntake: "faq-v2"`。Main 在 `product-remote` 也启用 intake Query。装配条件与调用路径见[架构参考](docs/reference-project-architecture.md#桌面查询与工作台装配)。Query 独占 `intake-query:mode/access/select-shop/select-conditions/search/copy/cancel` 与 Main 的 `intake-query:invalidated`；sender、role、主 frame 必须全部验证。显式合成 W5 另用 Query 专属的 `intake-query:sop-candidates` 投影与 `intake-query:open-sop-candidate` 点击意图，renderer 只持有本地候选句柄。Main 管理店铺、完整使用资格和展示复制句柄，renderer 不获得授权 token 或任意正文写剪贴板能力。intake Query 使用独立授权快照与检索，禁止回退旧检索和旧 hydrate。Fox 继续使用原有公告未读投影。Dashboard 独立 sandbox preload 在该合成 profile 上仅增加 `dashboard:intake-mode/current/command` 和失效事件；command 只接受共享类型化的候选、材料、人工质量检查、FAQ 文件选择/参与人确认/解析/报告保存、当前候选修订/服务端取消及原操作恢复意图，Main 拥有路径、字节、版本与操作 ID；停止等待不取消服务端任务，必须验证 Dashboard 主帧。详细入口和阶段限制见[资料导入开发说明](docs/how-to-develop-content-intake.md#p2-桌面-query-合成入口)。

同一合成 profile 的权限与账号都收在侧栏「设置」中，页内以「权限」「账号」两个页签区分。设置资格由 `PageUseSnapshot.settings` 的两个独立投影组成。只有 `grants` 为 `open` 才显示权限页并允许权限命令，只有 `accounts` 为 `open` 才允许坐席管理命令；仅有恢复说明的 `closed` grant 不打开设置。仅审核管理员可管理账号但不能新增授权，仅查询管理员两者都不可用。权限配置仅通过独立 `dashboardPermissions.current/command/onInvalidated`，对应 `dashboard:permissions-current/permissions-command/permissions-invalidated`。Main 验证 Dashboard 主帧，拥有有期限的范围/人员选择句柄和原始写请求；renderer 只传预览、保存、撤销及原请求恢复意图，不提供主体 ID、任意范围、URL 或操作 ID。预览不写授权，保存仍由既有授权事务重新校验；停止等待不等于撤销已受理写入。设置页不向 Fox/Query 暴露管理能力。`faq-v2` 的导航为工作台、内容库、SOP、资料审核、设置；原「本机草稿 / 知识库」页、`DeskKnowledge`、`dashboardDesk` preload、`dashboard:desk-current/command` 与 Main IPC 已删除。既有 `userData/desk-knowledge.json` 保留但运行时不读写。坐席 list、create、reset、recover-reset、disable 走 `dashboard:seats-command`；list 无字段，create 提交姓名、登录名、密码和「客服」或「客服主管」，reset 只提交登录名和密码，recover-reset 和 disable 只提交登录名。Main 持有重置的原操作 ID，核对时仅查询同一账号的原回执。账号能力由 `GET /v1/intake/seats/administration` 的严格 `{ canManage: boolean }` 投影确认，Main 在每条命令前再次检查当前设置快照。`127.0.0.1:43101` 的 `POST /password` 每次重读口令文件，读失败返回 503；已登记且启用的坐席首次使用临时密码时进入登录窗改密，服务端确认写入后才走原登录码交换。`preview=intake` 的账号只改页面内存。字段与取舍见[资料页与设置页](docs/reference-intake-pages.md)。具体模块归属和验证入口见[架构参考](docs/reference-project-architecture.md)与[资料导入开发说明](docs/how-to-develop-content-intake.md)。

- 坐席自助改密走独立的「账号信息 → 修改密码」入口和 `dashboard:seat-self-password`，不依赖管理权限或业务授权。Main 验证 Dashboard 主帧，renderer 仅提交当前与新密码或读取原操作结果的意图。产品会话绑定、文件替换和只读回执边界见[坐席自助改密](docs/reference-intake-pages.md#坐席自助改密)。

- 坐席管理采用请求时授权。服务端 `seat_administration_allowed` 的成功结果是命令的授权线性化点；此后撤销不取消已受理命令，撤销后的新命令必须失败。Main 的账号快照只控制窗口入口，API 检查才是授权边界。口令文件写入必须跨进程串行，并用持有者令牌、进程存活判断、原子替换和崩溃遗留锁回收保护读改写；数据库与文件系统不能假装为一个事务。create、reset、disable 的数据库与口令文件完成边界见[资料页与设置页](docs/reference-intake-pages.md)。

同一 FAQ 合成 profile 的五模块工作台保留旧业务 adapter 隔离。已发布话术和当前可用版本仅通过独立 `dashboardIntakeCatalog.current/command/onInvalidated`（`dashboard:intake-catalog-current` / `dashboard:intake-catalog-command` / `dashboard:intake-catalog-invalidated`）读取；Main 校验 Dashboard 主帧、拥有独立于 Query 的选择/资格、完整分页和截止。renderer 只传店铺/条件选择、刷新或停止意图，没有复制、任意 URL、主体、资格 token 或旧目录回退能力。四域来自本次资格范围；所见数量仅指当前条件，非全店总量。内容库、资料审核与设置页切导航保活，隐藏期间仍处理失效。未接线的经营统计、软件目录和公告不挂旧业务 API，页面上不写「未接入」。

## 3. 模块边界与依赖方向

以下细则描述桌面模块；`apps/api/`、`packages/contracts/`、`packages/database/`、根脚本与合同快照的所有权以 `docs/reference-project-architecture.md` 和对应获批合同为准，不把桌面无后端 / 无 preload 等局部约束外推到整个 workspace。

- `apps/desktop/src/main/`：唯一拥有 Electron / OS、BrowserWindow、原生 bounds、应用生命周期、Electron sender 身份判定和原生副作用；可复用 `shared` 中的纯授权谓词。
- `apps/desktop/src/preload/`：只把已授权的窄能力适配成类型化 renderer API，不承载业务状态或通用 IPC。独立入口（`login.ts`、`sop.ts`、`dashboard.ts`）必须内联 IPC 通道字符串，禁止 `import` `ipc-channels.ts`：否则 electron-vite 会拆出 overlay preload 在 Windows sandbox 中加载不了的 shared chunk，Query 会停在 parked。
- `apps/desktop/src/shared/`：只放跨边界类型、validator、状态模型、几何和纯函数；不得依赖 React、DOM、Electron 或产生 I/O。
- `apps/desktop/src/renderer/`：只拥有 React / DOM、局部交互和 ViewModel；当前基线读取合成数据，未来正式数据也必须经过受控 adapter。不得导入 `main`、`preload` 或 Electron，也不得直连数据库或持有凭证。
- `apps/desktop/assets/` 中的 canonical 资产是 SSOT；`apps/desktop/scripts/` 负责确定性派生。不得手改派生产物制造第二真源。
- 每个状态、协议、常量和不变量必须有一个写入所有者。当前所有权以架构参考文档为准；迁移所有权时必须同步合同、调用方、测试和文档。

## 4. 软件设计纪律

本仓以降低开发者可感知复杂度为首要设计目标。能够运行或测试通过，不等于设计完成。

### 4.1 用复杂度而不是行数判断设计

每次结构性修改都检查三种症状：

1. **变更放大**：一个需求是否需要修改多个位置或同步多份规则。
2. **认知负担**：完成常见改动是否必须同时理解无关模块。
3. **未知依赖**：是否存在难以发现的顺序、平台、状态或失败路径。

文件长度只触发审视，不自动触发拆分。不得为了减少行数，把一个内聚状态机按执行步骤切散，或让一次改动跨越更多文件。

### 4.2 优先深模块与信息隐藏

- 新模块必须能回答：它提供什么独特价值、隐藏什么知识、调用方最少需要知道什么。
- 只有当新模块以更窄、更稳定的接口隐藏一组内聚决策时才抽取；禁止只转发同名参数、重复现有 API 或仅为目录整齐而创建 wrapper / re-export。
- 时序、generation / epoch、ACK、bounds、平台差异和恢复策略应封装在拥有它们的模块内，不把配套规则推给每个调用方。
- 按“谁拥有并隐藏这项知识”划分模块，不按“先执行 A、再执行 B”划分模块。

### 4.3 每一层提供不同抽象

- 新增一层必须承担至少一种实质职责：授权、校验、策略、状态、转换、生命周期或错误归一化。
- 若一层只是把几乎相同的参数继续向下传递，应删除、合并或重新定义其抽象；安全边界所需的 preload 仍必须保持最小且有语义。
- 通用机制下沉，产品 / UI 特例上移。只围绕当前真实需求做“适度通用”的接口，不为假想未来预建模式、参数、插件点或框架。

### 4.4 消除错误状态，不掩盖错误

- 优先通过类型、validator、状态机和 API 设计消除无效状态，并在最合适的边界归并具有相同恢复策略的错误。
- renderer IPC、用户输入、文件和环境变量属于不可信边界，必须 fail-closed 校验；“定义错误不存在”不得削弱安全检查。
- 禁止未说明的空 `catch`、无证据 fallback、静默失败或层层原样 rethrow。只有在拥有恢复策略的边界才能有意合并 / 屏蔽同类错误，并须用注释或测试说明原因；影响用户承诺的可恢复失败必须给出可见反馈。内部诊断保留足够上下文，但不得泄露敏感信息。

### 4.5 注释记录不可从代码直接看出的知识

- 公共接口和跨进程合同说明调用方必须知道的语义、单位、边界、副作用、顺序与失败模式，不泄漏不必要实现细节。
- 实现注释解释“为什么”、不变量和非显然取舍，不逐行复述代码。
- 一项跨模块设计知识只记录在一个 SSOT；其他位置链接或导入，不复制会漂移的说明与数值。

## 5. 变更工作流

统一按[工程工作流程](docs/reference-engineering-workflow.md) 选择任务路径并推进；下列约束适用于各阶段。按一个可独立验收的功能组织工作区和 PR，保持实现、调用方、结果输出、必要验证与说明的完整性；不得按文件数量或机械处理步骤拆散一个验收闭环。

1. 需要理解或定位代码且 `.codegraph/` 存在时，先用可用的 CodeGraph；不可用、失败或结果不足 / 过时时，直接用定向 `rg` 和源码阅读继续，不询问是否降级。不为此自行安装或重建索引；纯文档 / 规则检查无需 CodeGraph。不要从文件名猜调用关系。
2. 修改前检查工作树并保护用户已有改动。代码 / 交互 / 架构变更先从正常入口沿调用链找到状态或数据所有者，再核对直接调用方、下游消费和失败恢复，确认局部调整能在正常路径生效。简述不变量、最小接口和验证面；小修改可用简短说明，不强制另写计划文件。文档修改说明目标与核验方式即可。
3. 涉及模块所有权迁移、跨进程合同或状态机重组的中等以上结构变更，至少比较两个边界方案，选择接口更简单、信息泄漏更少、调用方认知负担更低的方案。
4. 功能实施应完成本次授权的可运行纵向切片；不得留下伪按钮、未接线状态、临时重复常量或静默补丁。
5. Bug 若暴露重复知识、错误抽象或缺失不变量，应在授权范围内修根因；超出范围时明确记录债务、影响和后续入口，不用特殊分支伪装完成。
6. 结构性实现后按浅模块、pass-through、信息泄漏、重复、特殊情况、隐含顺序和晦涩命名做一次设计复审；普通局部修改只复核受影响设计，不默认启动额外 Skill、多模型或子 agent 流程。

## 6. 验证与证据

- 仅在依赖缺失或锁文件变化时安装依赖；统一使用 Node.js 24.x 与项目锁定的 pnpm，保留 `pnpm-lock.yaml` 的必要有效变化；是否提交仍受第 2 节授权约束。
- 验证按任务与风险选择：纯解释 / 诊断以必要的只读证据或安全复现完成；纯文档、注释与规则修改检查差异、引用和一致性（如 `git diff --check`），不默认安装依赖、启动应用或跑全量构建。
- 局部代码修改先运行受影响的测试及相关 lint / typecheck，涉及构建输入时追加 build。跨模块、公共合同、权限 / 安全边界、依赖或构建配置变更，以及完整基线验收 / 准备交付时，运行 `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build`；影响面不确定时扩大验证并说明理由。获批计划或 CI 的专项门禁仍须执行。
- `DEVELOPMENT_BRIEF.md` 的完整基线完成定义用于对应基线验收；`docs/how-to-verify-desktop.md` 提供命令与证据边界。日常任务如何选取检查以本节为准，不将文档中的“本轮”建议视作永久全量要求。通过后仅因新修改、失败或未解决风险重复运行；不能为得到干净工作树而自动提交或丢弃改动。
- Float 行为变更运行 `pnpm test:float`；handoff / 原生窗口集成变更追加相关 Electron E2E，完整 drag-settle 需覆盖其专项矩阵，不能只用 float 快测代替。品牌资产变更追加 `pnpm test:assets`；Dashboard 局部行为运行对应 component，涉及窗口生命周期 / 信任边界时追加相关 E2E。具体路由以 `docs/how-to-verify-desktop.md` 为准。
- 生成物、打包或目录调整追加 `pnpm workspace:check`；正式打包只使用对应 package 脚本及其 fail-closed 后验。Linux 用 `pnpm package:linux`，必须在 Linux 主机上跑，产物是 local-unsigned AppImage。
- 自动化不得冒充真实 Stage Manager、Dock、系统焦点、签名 / 公证或 Windows 合成器证据。未实机验证的项目必须明确标为未确认。
- 若环境阻塞，保留实现并报告命令、关键输出、阻塞层级和未验证范围；不得把“测试文件存在”写成 PASS。
- 检查结果按[工程工作流程的证据复用规则](docs/reference-engineering-workflow.md#5-验证与证据复用) 绑定被测内容、命令、输入和环境。报告、导出、评测及打包功能必须验证实际产物能被下游消费，不能以内部函数通过或子进程退出 0 代替完整结果验收。

## 7. 最终汇报

按任务汇报：解释 / 诊断 / 审查给出结论、证据位置、影响及未确认项；实施任务说明修改内容、影响的模块 / 信任边界、实际验证结果、相关未运行项与理由、已知限制及 Git 状态。纯文档任务可简短汇报，不套用无关的设备 / 发布清单。只有运行入口发生变化时才重复启动方法。

## 8. Skill routing

- 用户明确点名 Skill 时读取并使用该 Skill；未点名时按实际任务目标和流程收益选择，不因单个关键词或“拿不准”强制调用。简单解释、规则维护和局部修改不默认进入完整评审管线。
- 使用宿主实际提供的 Skill 加载方式；无专用 Skill 工具时读取对应 `SKILL.md`，不要等待不存在的工具。仅为审计 Skill 规则而阅读时，将其作为审计对象，不执行其启动脚本或工作流。
- 先按第 1.1 节确定只读或实施范围，再执行 Skill 中适用的步骤。诊断阶段不自动进入修复，审查不自动 auto-fix，讨论 PR / 部署不自动执行 ship。Skill 不能扩大 Git、发布、消息、真实数据或付费授权。
- 不把 Skill 的升级、遥测引导、安装、配置写回、自动 checkpoint commit 或跨任务同步当作当前任务的必要步骤；只有用户明确要求或当前授权确实覆盖时执行。无关引导不阻塞主任务。
- 用户指定 pstack 时，按[工程工作流程的路由规则](docs/reference-engineering-workflow.md#3-gstack-路由)执行。跨阶段功能沿用已有任务卡或执行清单，逐项记录可验收结果、依赖、负责模块、实际证据与待决事项。
- 仅在用户要求或实际采用的 Skill 明确需要且任务范围允许时使用多模型 / 子 agent。开发和审查沿用用户已选的模型，pstack 角色配置按 Codex 全局规则读取。产品运行链中的外部模型仍按第 2 节专项批准。
- 工具不可用时，区分必要信息与可选流程：缺少必要信息才停下询问；可选步骤可用等价方法完成或说明未执行，不伪报 Skill / 外部模型审查完成。

仓库默认 Skill 路由见[工程工作流程](docs/reference-engineering-workflow.md#3-gstack-路由)。先确认任务范围，再执行适用步骤；按完成条件和可复核的证据判断任务是否完成。

## Health Stack

- typecheck: pnpm typecheck
- lint: pnpm lint
- test: pnpm test
- shell: shellcheck apps/desktop/scripts/generate-mac-icon.sh
