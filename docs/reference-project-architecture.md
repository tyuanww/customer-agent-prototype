# 项目架构与目录边界

本页记录实现，批准边界见[章程](../PROJECT_CHARTER.md)和[正式衔接](reference-api-adapter-handoff.md)。DEV-M0/M1、G1A-E0、D1–D5 保留历史口径。S0 默认合成 fixture，真实数据与正式运行未放行。

[P2](reference-content-intake-p2-contract-handoff.md) `v0.3.26` 锁定 OpenAPI `1.22.0` / `schema.v1.25`。`packages/database` 的 0031–0035 依次接收政策、确认直发、组织与会话等权限合同、CSV 守卫和旧目录八函数权限。0079 投影身份活动，0080–0081 要求导入绑定当前主体及显式租户。

FAQ 合成入口支持 CSV/XLSX、候选修订和取消、质检、来源确认、发布及查询复制。API 固定 `direct-v1`。发布和回退由 Main 二次确认，API/SQL 复核授权、范围、版本并原子提交。无审批 provider、新 ACL 或生产路由。`approval-v1` 首次直发须先修订，历史与混合目录保留审批谱系及失效规则，旧未知操作只查回执。

[桌面检索](reference-desktop-retrieval.md)拥有字段权重、读取和窗口接线，`packages/retrieval-core` 仅管分词、BM25、RRF、余弦与门槛。

## 1. 先看整体

```text
apps/desktop/src/main/main.ts
├─ overlay-controller   Fox / Query 生命周期
├─ desktop-shell        Tray、菜单与 Dock
├─ desktop-lifecycle    activate 与 shutdown fence
├─ window factories     安全偏好及 renderer loader
├─ Electron / OS        剪贴板、bounds、快捷键、托盘、菜单、显示器
└─ 白名单 IPC → preload/index.ts 的 CustomerAgentApi 或独立 preload
   └─ renderer/App.tsx 按窗口角色分发
      ├─ FoxApp         浮窗、拖拽、贴边、睡眠、交接
      ├─ QueryApp       查询胶囊与复制。intake 走 Main 资格快照，旧版用 BM25/embedding/hydrate Top 3
      ├─ DashboardApp   五模块工作台，旧版为概览、话术库、SOP、内容、同步
      ├─ LoginApp       独立登录窗，选择飞书或账号
      └─ SopApp         独立流程窗，含过敏售后切片 1

shared 只放三端须一致的类型与纯函数
  contracts / overlay-events / query-layout / geometry / security

contracts/upstream（不可变输入；同一受锁 snapshot）
  ├─ packages/contracts（bundle / generated TS / runtime validator）
  │    └─ apps/api → 合成身份 / 内容闭环 / search / announce（loopback only）
  ├─ packages/retrieval-core（BM25 / RRF / similarity / threshold；纯算法）
  │    └─ apps/desktop → shared adapter 注入字段权重、分词和检索策略
  └─ packages/database（0001..0035 / catalogue / ledger / verify）
       └─ migration owner 控制面（只 apply/verify，不进入 API 请求路径）

apps/api（DEV-M1 COMPLETE）
  ├─ runtime pg.Pool → readiness + policy read + SearchBackend + Events
  ├─ isolated admin pg.Pool → PolicyAdminRepository → set_policy_flag only
  ├─ product-auth-service → isolated auth pool → frozen identity SQL
  │    └─ synthetic / Feishu identity providers → PKCE login-requests + loopback password or Feishu OAuth
  ├─ content-object-store + content-import-service → CSV/XLSX persist then runtime enqueue
  └─ legacy synthetic G1a runner → isolated PG15 → same SearchBackend（NOT_EVALUATED）

apps/api/tests/support/g1a-e0（test-only；不进入 dist）
  └─ off-repo closed package → verifier → isolated PG15 → same SearchBackend
                                      └─ scrubbed aggregate report + mandatory cleanup
```

狐狸唤起旧检索，逐次 `refreshAnnounce`，hydrate 取 Top 3 原文。人工选中走白名单 IPC 复制。不准反馈限 Live UUID。

### 桌面查询与工作台装配

`renderer/main.tsx` 解析一次窗口角色并交给 `App`。Fox、Query 保留同步入口，工作台、登录和独立 SOP 窗按角色加载各自的代码与样式。工作台预览桥只在 localhost 或 127.0.0.1 且带 `preview=intake` 的工作台页面加载。

`PageUseReader` 只用于新版工作台。登录时预读设置资格，旧 SOP 目录保持关闭。工作台 SOP 页依据 `workbench-mode` 提示可用的查询路径，登录时不请求旧目录。旧版目录读取和 SOP 写入后的刷新保持独立。

`synthetic-local` 以分端口回环 API 和身份服务启用 `contentIntake: "faq-v2"`。`product-remote` 经 HTTPS 装配 intake 工作台及 `ContentIntakeQuery`。须有服务、会话、授权和发布。上线另批。

Main 和工作台按 `workbenchKind` 选择查询入口。`faq-v2` 和 `product-remote` 下，Main 不为 Query 创建旧检索实例，拒绝其旧搜索、复制、事件、偏好、合成商品目录及公告操作。Fox 保留公告未读投影。intake 入口校验 profile、资格和 IPC。[工作台](#3-窗口和安全边界)缺会话或统计无冻结合同，须说明数据出现条件，禁写「未接入」或冒用 VOC、工单合成数据。

[旧工作台](#3-窗口和安全边界)经独立 `dashboard.ts` 读取待办与目录。目录无 announce 快照才读磁盘 hydrate 或本机索引。Main `publishDraft` 先 `POST /v1/content/import`，staged 后 `POST /v1/content/publish`，不挂起 `/v1/admin/content/reviews*`。renderer 不直连 API。并行 API 只接合成内容。本机 `feishu.env` 可接正式飞书身份，不代表生产部署。

intake Query 不走旧公告。每查重取资格、全量快照和复制句柄。仅当 Main 核实本次完整有效的 FAQ 快照无条目时，`intake-query:search` 在成功的 `rows: []` 上加 `emptyScope: true`。问句未匹配不加。读取失败报错。清除话术筛选沿用 `selectConditions`。

发布、选择代次、范围、有序内容均一致才复用索引。字段指标题或单条活跃问句。

- 忽略纯单号。连字符型号优先于同前缀多款简码（1–3 字母、1–5 数字、0–2 尾字母，排除 IPX 等防护等级）。单款须匹配。空格前中文系列若见于标题，有效词须与简码同字段。否认款仅在重提比较时保留。
- 两个已知连字符型号无共同字段时，依位置、状态、后缀或操作对象定款。地点冲突不猜。「剩下」须清洗同部件并核同稿登记。末问双字词按标题 2 分、问句 1 分取唯一最高分。缺属性、字母数字对象或末段证据留空。旧款、展示款、代问、当前机器看末问主语。前后者取最近唯一枚举。做法核问句动作和部件。可行性核同字段动作和末级部件，上级查词尾。英文操作问句有整句登记时限该稿（可去末标点）。否则对象忽略连接符，核同字段和并列动作，正文可补动作，开关核标题和相邻回指。清洗兼查同句擦净。有原主题命中时限该子集。单字做法、位置、时间、颜色、设置及操作追问查主题。不明仍限双码。
- 型号声明可带系列，无唯一稿留空。残号须匹配登记主题，排除字段或正文点名型号的稿件，明确举例或正文声明通用除外。单款多稿核动作及对象，兜底查字段主题或正文全词（至少两个）。另验物流、并行、告警、语音控制、驱动及维修收费。
- 换款只认出旧款时，核对系列、简码及同源同类唯一同题标题。两款稿件须无适用及风险说明，同题稿无结构化范围或跨款提示，问法符合跳过项与目标操作，正文各含对应步骤。
- 双码比较、共用或未消歧须同字段。磨损型号问夹持厚度，仅两稿各写一款、无适用和风险说明、去型号及上限后标题和规格格式相同、毫米上限冲突才留空。三稿保留辨型线索。分问核属性或主题。数量、属性、间隔题前二标题切题且仅型号不同，可按列举或指定顺序。省略对象须型号后恰为动作加「频率」。强匹配和多维尺寸优先。非错发跨款、分问、弃款过滤错发标题。比较、单款订单或声明消歧核末句有效非型号词，至少中一词，「这单买」「订单买」须全中。尾缀 W 不计瓦数。
- 整句、单字段全词、服务依次优先，层内用 BM25。无强制型号或运费等其他主诉，唯一服务取前 16 首个同场景字段。破损、换码、分包须有对应动作，忽略否认和办结分句。同单位少收问拍照可匹配少件，单句否认回退须全词命中。缺词且无服务时，前五首个命中唯一主题及全部已收录词（至少一个）的字段提位。
- 双简码按实物纠正。未定款或多维尺寸分问，依自用、代问、来源交换仅型号不同的前二。图示和实物标签并问附配件，须明确指图或自用，无指定、否认、服务、适配、比较。限款还须两码至少两字母、同源同类、各唯一同主题标题，无产品/场景引用、家族覆盖和问法，正文同前缀直答同配件，适用和风险说明相同且未点名两码。改址按「现在」，已揽收紧接仓库等相反报告须双证据。
- 服务可替代词项重合。除归一整句外，字段或正文须有属性。退货查使用状态，直接问查「品名除外」。单问库存且标题正文无依据、只答配送时间，登记也不展示。按词项、属性、包装过滤，限三条。

## 2. 目录归属

| 目录 | 只负责什么 | 不应该放什么 |
| --- | --- | --- |
| `apps/desktop/src/main/` | BrowserWindow 生命周期、原生能力、IPC、安全关闭与失败处理。D1 会话，D2 检索复制，D3 `product-announce.ts` 管租约、ACK、快照分页与 `content-updated`，D4 无命中求助，D5 消费发布 API。仓外 BM25/hydrate/MiniMax 规划与重排、`product:inaccuracy-report`、按源存储的 `product-last-seen`。工作台见第 3 节 | React 视图、业务 fixture、通用 HTTP 客户端 |
| `apps/desktop/src/preload/` | overlay `index.ts` 把 `CustomerAgentApi` 白名单暴露给 Fox/Query；`login.ts` / `sop.ts` 是独立入口，通道字符串必须内联 | `ipcRenderer` 通用转发、Node 文件系统、token、独立 preload 去 import `ipc-channels.ts` |
| `apps/desktop/src/renderer/` | 狐狸、查询胶囊、Dashboard、登录 chooser、SOP 投影和其 CSS | Electron 主进程对象、数据库连接、真实客户数据 |
| `apps/desktop/src/shared/` | 跨界协议、类型、校验、几何、纯状态函数。检索适配器将字段权重、分词和弃权策略接入 `@customer-agent/retrieval-core` | DOM、Electron、React，或在通用包硬编码产品策略 |
| `apps/desktop/` | 当前唯一 Electron workspace package；拥有源码、测试、配置、桌面资产、打包输入和产品版本 | Application API、DB、真实数据，或第二套 Electron 入口 |
| `apps/desktop/assets/` | 品牌主资产与可确定性派生的 app icon 输入 | 截图、构建包、临时导出 |
| `apps/desktop/scripts/` | 图标生成、桌面打包与包后验 | 运行时业务逻辑、workspace 合同接收 |
| `apps/api/` | 命名 profile、公开/私有配置分离、Fastify 生命周期、runtime/admin 双 pool、mock/Feishu 登录 provider（配置边界见 API 运行配置）、service readiness、策略读写、受控搜索与事件事务边界、合成 CSV/XLSX 持久接收、冻结 iteration-task 列表/开始/关闭、OpenAPI 1.14.0 ops-loop HTTP（不准、SOP、话术草稿、检索账、软件目录） | 桌面 fixture、renderer、migration owner、未获准的真实组织/审批输入、真实业务数据、桌面 adapter、worker 解析或外部 bind |
| `apps/api/tests/support/g1a-e0/` | 测试专用仓外输入校验、一次性 PG15 装载、同一 SearchBackend 评测、聚合报告与清理 | HTTP route、事件写入、桌面依赖、长期数据库、真实内容或正式构建产物 |
| `apps/api/tests/support/intake-synthetic-*.ts` | 全新临时 PG15、合成 FAQ/SOP 来源、实际身份／资料 HTTP 模块及直发状态统计；只提供受控合成宿主与清理 | 桌面 adapter、业务配置、已有数据库、真实身份／飞书、正式 factory／ACL、审批 provider 或自动续期 |
| `scripts/intake-synthetic/` | 跨应用合成验收与前台 CLI；SOP 测试组合上述 HTTP 宿主及真实 Main `ContentIntakeUsage`，验证第二坐席复制文字、系统图片预览及资源清理，归入 `pnpm test:intake:synthetic` | API 反向导入桌面、生产运行装配、真实数据；内存剪贴板回调不替代 OS／Electron 人工验收 |
| `apps/api/src/search-decision.ts`、`search-relations.ts` | 产品搜索判定、内部诊断，以及有界正文关系/否定/论元语义；实验复用同一规则 | 人工来源注解、实验 fixture、HTTP 诊断字段或绕过来源门禁 |
| `apps/api/experiments/search-decision/` | 合成搜索判定实验与验收工具：固定产品源码哈希 + 仅重定位 import 的诊断副本、合成夹具、需求判定和事实/行为/失败门禁 | 产品 `src` 行为、SearchBackend、真实来源、runtime 依赖、正式构建产物 |
| 根 `scripts/` | 合同快照接收、workspace 卫生门、架构依赖门（`pnpm check:architecture`）、W6 正式服务候选产物组装与隔离后验 | Electron 运行时、UI、真实凭证或部署动作 |
| `contracts/upstream/` | 来自项目记录仓、带来源 SHA 与双哈希的不可变机器合同快照及消费锁 | 手改合同、运行时跨仓读取、凭证、生成类型或 Ddev 状态真源 |
| `packages/contracts/` | 在共享快照锁内确定性生成 OpenAPI bundle、TS 类型和 component runtime validator；构建 Node 可执行 `dist`，拥有生成物指纹、验证扩展与有上限的脱敏错误形状 | HTTP host、路由策略、DB migration、renderer、凭证或真实数据 |
| `packages/retrieval-core/` | 纯 TypeScript 检索算法：BM25、RRF、余弦相似度、分数门槛和字符分词；通过显式输入隐藏算法细节，不拥有产品字段、HTTP、Electron、数据库或 UI 策略 | `apps/*` 依赖、产品字段权重、合成/真实数据读取、运行时 I/O |
| `packages/content-intake/` | 标准 FAQ 的 XLSX / CSV 解析、预算前检、错误/模板实物及可取消子进程；`faq-rules.ts` 独占格式无关业务校验，`csv.ts` 拥有原字节 CSV 格式边界；同一 runner 按服务端来源上下文选择解析器，P2 API 消费正式编译产物 | 不拥有授权/审批/正式候选、renderer IPC、真实来源或自行发布；experiments/csv 只保存合成原字节夹具 |
| `packages/job-roster/` | 稳定职务目录、有限别名窗口，以及 `GET /v1/auth/job` 响应解析。登录登记和桌面按钮都读 `JOB_ROSTER` | 不连接数据库，不签发授权。Electron 预加载不能引用这个包，权利表在预加载里手写同一份句子 |
| `apps/api/src/content-intake/` | 按主体核验组织、岗位与业务授权。原子授权、接收解析、direct-v1 材料冻结、修订取消、来源确认、封闭质量计划与逐条人工检查。publication 管确认意图、原操作恢复及原子 SQL 发布，提交或成功回执恢复后才登记图片预览。rollback 预检上一版、复核全部范围并出新发布回执。evidence 管来源确认及只读旧审批，四个审批写口拒绝 MODE_CONFLICT。usage 绑定会话、店铺与选择，验来源材料、混合政策谱系、最早截止，逐页重验投影。discovery 按会话与完整权限版本分页 | [注册条件](how-to-develop-content-intake.md#运行接入准备与并行边界)。不增应用 ACL、审批 provider 或第二 current，禁伪造通过、隐式 bootstrap 或认领旧同域内容 |
| `apps/api/src/access/` | 唯一运行时准入所有者：精确 `METHOD path` 策略注册表、public allowlist、typed `AccessDecision`、Query／Dashboard settings／administrator 三投影、有界去重拒绝审计和 DB snapshot adapter。所有全局 API 路由在注册时必须声明策略；未知路由失败关闭 | 不拥有业务写事务、grant 状态机、角色上限值或 route 处理逻辑；投影不是写入票据，命令仍由 content-intake 事务与 PostgreSQL 最终复核 |
| `apps/api/src/content-intake/usage-http.ts` | 六条[使用路由](how-to-develop-content-intake.md#p2-桌面-query-合成入口)验认证、查询、错误及响应。保留私有认证引用，复用 usage 事务 | 产品认证与 `intakeDependencies` 齐备由 app 注册。隔离合成宿主复用。无桌面依赖或新 ACL |
| `apps/api/src/content-intake/grants-http.ts` / `authority.ts` / `discovery.ts` grants | 管理插件共用 requireProductSession service。冻结合同管列表、只读预览、创建及撤销/接管。预览与创建共用批次校验。SQL 扫描前限可管理范围。菜单与签发共用有效分配授权 SQL，拒绝失效根下委派，最终复核母授权 | 无第二套规则，不创建 root allocation。游标不含无权扫描行。预览不写入，无回执 |
| `apps/api/src/content-intake/management-http.ts` / `files.ts` | 上传按管理上下文和参与人目录接收，有界串行解析。服务端摘要、容量门、会话锁、材料分页、Excel 错误报告、来源确认、只读旧审批、确认发布、取消、上一版回退。永久回执按主体+action+operationId 查。质量 HTTP 管摘要、样本、提交、回执。`http-boundary.ts` 管认证引用、GET 空正文、错误和分页。候选地址与正文键须一致 | 新审批请求或刷新拒绝 MODE_CONFLICT。禁客户端角色、材料摘要、正文行或审批结论。越范围须另做纠正候选。`seats-http.ts` / `seats.ts` 按配置提供独立账号资格、坐席命令和只读重置回执 |
| `apps/desktop/src/main/content-intake-usage.ts` | Main 管店铺、代际和取消。用 ProductSession 最小能力原子组装分页快照、复制原文。按句柄验会话、上下文和原截止。发布保留，已知撤权、退出或换店全失效 | Query、工作台目录和封闭探针共用。正文仅驻内存，FAQ 不含 SOP 节点或边 |
| `apps/desktop/src/main/content-intake-access.ts` | 同一 ProductSession 下读齐权限和来源，复读核对可见权限，处理取消、会话代际和店铺筛选 | 调用方同上。限时提示仅供选择，查询重签资格。缺名称保留店铺编号 |
| `apps/desktop/src/main/content-intake-query.ts` / `content-intake-query-ipc.ts` | 单个可信 Query 的店铺发现、查询、登记词项选择、截止、展示句柄及销毁。取消不影响发现。IPC 验主帧、角色和精确参数 | [检索](#桌面查询与工作台装配)仅用 usage 授权快照，索引超预算整次失败，禁用旧检索、旧 hydrate 和管理写口 |
| `apps/desktop/src/main/content-intake-upload.ts` / `content-intake-native-files.ts` | FAQ 原生 CSV/XLSX 上传生命周期、精确旧键修订、贡献人声明、原操作恢复、解析任务与完整 XLSX 错误报告；文件模块独占原生选择、有限读取和原子保存 | 仅合成 profile；路径/文件字节/actor/原键留 Main；停止等待不撤销服务端任务；报告复用 ProductSession 的认证、epoch 与有限 XLSX 响应 |
| `apps/desktop/src/main/content-intake-management.ts` / `content-intake-management-ipc.ts` | Dashboard 候选／材料选择、来源权限提示、限时投影与关闭提醒；Main 保管来源确认、发布、取消的精确原操作正文；direct-v1 发布冻结请求后调用默认取消的原生确认，迟到确认受会话／取消代际及当前权限约束；人工质量检查复用 ContentIntakeQuality；新审批命令拒绝，旧审批只读；未知直发查原回执或重试原请求，旧审批发布仅查原回执，成功后另读当前状态 | 仅 FAQ loopback 合成 profile；窄命令不接受 actor/key/操作 ID/URL；来源失权和会话变化清空材料；确认不等于权限或审批通过，旧未知请求不得改写 confirmed 后重发 |
| `apps/desktop/src/main/content-intake-rollback.ts` | 独占上一版回退计划、影响摘要和精确未知操作恢复；执行前复用 Main 原生确认展示目标与范围；管理模块拥有会话、取消和有效期，renderer 只传版本选择与操作意图；旧审批历史可读但不续期 | 仅 FAQ 合成 profile；回退是新的确认发布，不直接还原 current；旧未知审批请求只查原回执；权限不足只展示有权范围和纠正上传入口 |
| `apps/desktop/src/main/content-intake-permissions.ts` / `content-intake-permissions-ipc.ts` | 内容管理内的业务权限配置；复用完整授权/来源发现与已登记人员目录，持有限时选择句柄、只读预览、精确保存/撤销请求、未知结果恢复及窗口关闭提醒；人员自己的较早截止独立失效 | 仅 FAQ 合成 profile；renderer 不构造主体/范围/操作键；当前姓名不可用的历史授权按记录编号、范围和原原因核对，不猜名字；本片 UI 不新增 delegation/root allocation/接管操作 |
| `apps/desktop/src/main/page-use.ts` / `seat-account-ipc.ts` | `PageUseReader` 并行投影授权分配资格与账号管理资格，使用同一 session epoch 拒绝迟到结果；`dashboard:seats-command` 把 list/create/reset/recover-reset/disable 意图交给产品 API；Main 持有原操作 ID | 远程及显式 FAQ 合成工作台可用；Setting 入口只认 active grant 或 active account 能力，仅有恢复说明的 closed grant 不打开；Main 校验主帧和当前账号快照，renderer 不持主体 ID；建账号不自动授予业务权限 |
| `apps/api/src/content-intake/seats.ts` | 管理员资格检查采用请求时授权；成功检查是命令的授权线性化点，后续撤销不取消已受理命令，撤销后的新命令失败 | 资格检查与数据库写入不在同一事务；数据库身份与外部口令文件也不是单个原子提交；create、reset、disable 各自完成边界见资料页文档 |
| `apps/api/src/content-intake/seat-self-password.ts` / `apps/desktop/src/main/seat-self-password-ipc.ts` | 自助改密通过私有产品会话绑定和既有密码准入定位当前坐席，口令文件负责并发时的凭据版本核对与原子替换；Main 持有原操作 ID | 入口独立于账号管理和业务授权。Dashboard 主帧只提交当前与新密码，或核对原操作意图。会话和结果边界见[坐席自助改密](reference-intake-pages.md#坐席自助改密) |
| `apps/desktop/src/shared/seat-account-intent.ts` | 账号意图、账号列表与口令写入结果的类型和解析器 | 账号列表由 Main 读取；密码状态、创建补救和重置核对见[坐席命令](reference-intake-pages.md#坐席命令) |
| `packages/unified-contracts/src/runtime-ports.ts` | Mac 业务预留及各环境固定端口对，监听与 loopback 地址校验。API 和桌面使用包入口，Node 脚本直接读源码 | 环境根目录、数据库、进程生命周期和用户数据路径；这些分别由合成栈脚本与 Main 的配置边界拥有 |
| `apps/api/src/content-intake/discovery.ts` managementContext | 在原内容事务和发布锁内投影当前来源版本、本人 principal、事实版本、发布基线及最早有效期；只允许当前来源 import，receive 重新验权并比较版本 | 只读输入提示，不是资格、租约或提交票据；仅隔离宿主注册，不从 userId 推断主体或把未知基线当空值 |
| `apps/api/src/content-intake/discovery.ts` candidates | 会话及完整权限绑定的候选游标；每页最多扫描 limit 个版本，readiness 复用 readCandidate | 可因动态状态过滤返回带 nextCursor 的空页；非同一时刻快照；不推断当前发布基线 |
| `apps/api/src/content-intake/discovery.ts` principals / `transaction.ts` 身份投影 | 冻结参与人目录的来源/用途授权、会话及权限绑定游标；transaction 统一拥有主体事实/岗位投影，一次批量读取最多 limit+1 条身份；正式账号从 `app_users.display_name` 取标签，合成宿主可显式注入登记标签 | 贡献人可禁用或无业务 grant，授权接收人复用原岗位/同人规则并须事实新鲜；系统主体及两个旧合成身份的已知旧事实不进入目录，后者作为当前操作者或有新事实、姓名、飞书绑定、组织登记或核对基线后的新登录时恢复正常判断。迁移 0079 的受限函数只返回新身份活动的布尔值，不暴露身份标识；通过用途过滤的主体缺标签时整页失败，历史和授权不变 |
| `apps/api/src/content-intake/sop-graph.ts` / `contract-view.ts` | 现有 facade 内的完整图闭包、canonical、精确依赖、媒体 owner、联合质量目标及受控当前图分页；exact view 通过可信请求上下文传递，持久 job 与 receipt 保留原 view | 既有权限、事务、current 与回执所有者继续负责原职责；C query wire 与权限事实由独立 query owner 拥有，D continuation 与受控媒体消费由下述 active owner 接线 |
| `apps/api/experiments/content-intake-p1/` | P1 权限/委派、材料/人工审批证据与提交点合成模型；复用 test-support 身份摘要工具 | API dist、正式 HTTP/DB 权限、真实飞书请求或第二发布指针 |
| `packages/database/` | 在同一已验证快照内确定性生成当前九十四段 migration：0031/0032 为直发增量，0033 原子安装冻结运行伴随合同，0034 追加CSV格式守卫，0035追加旧CHECK执行闭包，0079 投影身份活动，0080 将导入批次租户绑定到当前内容主体，0081 拒绝没有 principal 或只有 `default` 租户主体的新增导入批次；0082 收敛权限 evaluator，0083 保存旧 SOP projection，0084 登记 unified storage，0085 完成正常图生命周期事务，0086 登记显式查询事实和独立 query lease，0087 拥有 continuation 生命周期与历史媒体授权，0088 接入正式资源停用材料、质量与发布谱系以及 v12 的完整资格和精确查询证明，0089 完成坐席名称投影，0090 登记负责人明确确认的文件查询事实，0091 批量校验 SOP 条目停用，0092 维护管理员查询授权策略，0093 为既有授权查询复用执行计划，0094 简化授权版本摘要的序列化；拥有 catalogue、私有账本、合法前缀／N-1 升级规划、同会话锁／事务、稳定错误及 PG15 精确后验 | 创建连接、读取环境变量、API repository、desktop adapter、凭证、真实数据、部署或备份恢复 |
| `apps/desktop/tests/unit/` | 纯函数、协议、脚本和安全合同 | 真实 OS 交互断言 |
| `apps/desktop/tests/component/` | React 状态、焦点、拖拽和视图行为 | 打包产物验证 |
| `apps/desktop/tests/e2e/` | Electron 窗口、renderer→preload→main 的集成链 | 把合成输入写成真实 macOS/Windows 证明 |
| `docs/`、`evidence/qa/` | 可读合同、教程、验证方法和冻结证据 | 可执行源码、运行时缓存 |

历史 OpenAPI1.19 管理上下文未新增 DDL，当时26段 SQL 的来源和校验和保持不变。当前1.21/schema1.23消费保留前32段，已有三十二行账本只追加0033。迁移规划器仍允许同 DDL、不同合同身份的已审前序，但逐行来源和校验和不得改写；旧1.17与1.18的同目录兼容证据保留。证据见[管理上下文验收](../evidence/qa/content-intake-p2-management-context/README.md)。

产品迁移 `0080_bind_import_batch_tenant` 拥有导入批次的租户绑定。历史导入入口仍写入 `default` 租户，但授权已经按当前 actor 的内容主体判断；该触发器从 `content_intake.principals` 读取同一 actor 的真实租户，使批次、当前发布、暂存行和来源版本在同一租户下完成发布校验。`0081_require_import_batch_principal` 把该边界收紧为强制不变量，actor 缺少唯一 principal 或 principal 仍使用 `default` 租户时拒绝新增批次，不创建主体，也不接受 renderer 或 HTTP 传入的租户。

产品迁移 `0026_intake_discovery_index` 只增加非撤销授权按主体/范围/来源/动作/截止检索的物理索引；`authorization_deadline` 仍是业务判定所有者，原 ACL 与旧迁移不变。容量消费及边界见[授权发现验收](../evidence/qa/content-intake-p2-discovery/README.md)。

`apps/api/src/content-intake/organization/` 管原生分页观察、版本登记刷新和唯一 writer。沿用内容锁、事实历史及版本指针、撤权代次。0033 要求组织存储与 provenance 同事务。限可信服务 transport 和受限组织池，不建主体或业务授权。`experiments/intake-organization/http-transport.ts` 管回环 HTTP、响应预算和取消释放。应用级 session 按租户/app 共享令牌代次、失效、关闭和配额，借用不得重置。正式飞书 transport 未装配，双扫描不保证上游原子性。见[合成接入](../evidence/qa/intake-parallel-recovery/runtime-formal/README.md)、历史[组织刷新](../evidence/qa/intake-organization/README.md)和[原生观察](../evidence/qa/intake-organization/native-observer/README.md)。

`apps/api/experiments/intake-runtime/runtime-candidate.ts` 独占合成候选启停、回环 HTTP 与组织令牌配额。限本机 Unix socket、五个不同登录角色、受控对象目录和同 tenant/app 合成身份与组织。复用 auth 会话、组织登记观察写入和 business/usage/worker 服务，保留私有 actor，并验当前范围有效组织登记。真实 OAuth 租户证明与可信 registrar 绑定须另验。候选不进 API dist 或生产 app/server。[23 项 PG15 及关闭异常](../evidence/qa/intake-runtime-closeout/README.md)。

`apps/api/src/content-intake/capacity.ts` 是 P2 磁盘容量生命周期的唯一 API 所有者，复用对象存储分配 ID、落盘前准入、持久删除。0029 私有账本在既有内容锁下统一计入输入、报告、普通/回滚审核包；所有调用方在同一业务事务采用。释放先写 tombstone 阻止迟到采用，再在锁外删除文件并同步目录，最后释放额度。未知提交、已登记引用、未知磁盘文件和历史资料不得因超时推断可删除。报告预留被明确拒绝时仍将任务终结，避免占满候选配额。没有新 renderer/HTTP 能力或生产 ACL；规则与实际证据见[容量验收](../evidence/qa/content-intake-p2-capacity/README.md)。

产品迁移 `0028_intake_family` 拥有完整原生目录的显式家族关系与冲突证明，正常发布/回退通过同一 publications 触发器执行；usage在签资格和每页读取时复用私有校验。解析包只解释K列显式编号，API材料保存合同字段；usage按授权、时间、商品/场景先筛选，再以选中组合的完整覆盖选择店铺稿/通用回落，最后分页。没有renderer规则副本、标题推断或第二current；旧发布遇family明确拒绝，应用ACL仍关闭。

产品迁移 `0031_intake_direct_v1_22` 接收不可变发布政策、确认时间及跨政策复合外键；`0032_intake_direct_publication` 接替0024／0027中的私有发布与回退运行函数，复用同一 release/catalog/lineage/current/公告原子事务。新操作要求 confirmed，票据不伪造审核人；混合目录按原政策继承真实旧审批及来源／内容失效门。服务器记录确认受理时间，当前操作人权限和最早截止仍在最终事务复核。0032当时保留security-invoker；0033后按冻结用途ACL交NOLOGIN属主以SECURITY DEFINER执行，旧app_*没有新增EXECUTE；API 同时写永久回执并在 COMMIT 前重验截止，旧未知操作不得改写成新直发。字段/证据映射见[P2 交接](reference-content-intake-p2-contract-handoff.md#候选到发布底座的映射差集)。

产品迁移 `0023_intake_quality` 拥有不可变候选质量计划/逐条检查及质量状态投影，不签发发布资格，应用 ACL 不变。

`apps/api/src/content-intake/quality-access.ts` 拥有质量 HTTP 的有界摘要、完整样本分页、进程/会话/事实/授权/候选/阶段绑定游标及精简历史回执；`quality.ts` 继续拥有内部计划与阶段提交，复用合同 validator，写前用 PostgreSQL 实际 jsonb 文本检查字节预算。两者均复用同一事务与永久回执，不新增质量引擎。OpenAPI1.18 仅改 HTTP，生成器固定全部 26 条旧迁移的来源与校验和；规划器只在相同 DDL 哈希时允许完整旧目录作为已审前序。

`apps/desktop/src/main/content-intake-quality.ts` 拥有 Main 内存中的候选键、完整质量样本、人工检查草稿和未知写入恢复。复用 ProductSession 的身份与传输，由隔离合成根探针及显式 FAQ profile 的 Management 消费；renderer 仅传人工判断，生产入口仍未放行。每页 8 MiB、最多 500 页且合计 32 MiB，不交部分数据；历史回执只解决原操作结果，当前状态须重新读取。

产品迁移 `0022_intake_legacy_fence` 在既有数据库发布入口内拥有旧整域写影响集、统一首锁及目录/谱系继承；API 不自行复制该判断。内部 helper 只供现有 definer，应用 schema 继续封闭。边界与验证见[资料导入开发说明](how-to-develop-content-intake.md#p2-旧发布入口共存门)。


### 依赖方向门

显式 FAQ profile 无 `ProductAnnounce`。Main 为 Fox 提供空公告投影，仍验 sender、role 和主帧，不触发 hydrate 或网络。

`pnpm check:architecture` 静态查源码与包依赖，失败报文件、规则和修复方向，非零退出。别名沿用 `apps/desktop/tsconfig.json` 的 `paths`。

| 规则 | 禁止 | 允许 |
| --- | --- | --- |
| `renderer-no-privileged-import` | main、preload、Electron、数据库 | `@shared/*` 纯类型与函数、React 视图、`@customer-agent/contracts` 类型 |
| `renderer-entry-missing`、`renderer-unreachable-module` | 桌面构建缺少 `src/renderer/main.tsx`，或 renderer 中存在入口无法到达的源码模块，包括孤立引用环 | 静态导入、类型依赖、字面量动态导入及已有检查器可解析的文件引用。声明文件不单独报错，测试专用代码放在 tests |
| `preload-no-generic-ipc` | 暴露 send/on/invoke 或可选 channel | 私有 helper 调固定 channel |
| `packages-no-app-dependency` | packages 依赖 apps | 其他包、Node 内置模块及根 scripts |
| `api-no-desktop-dependency` | API 依赖桌面 | contracts、database。仅 `apps/api/tests/backend-runtime.e2e.test.ts` 动态装载 main 的 `product-http`、`product-session`、`product-announce`、`product-search` |
| `shared-no-ui-runtime` | React、DOM、Electron、renderer、preload、main | contracts 类型及 `node:crypto` 等纯计算。可用 document/window 作参数名，禁读同名全局对象 |

`DEV-M0-W1` 仅移动桌面包到 `apps/desktop` 并同步路径、包、测试与打包，保留根 pnpm 入口，不改 IPC、API、DB、UI 与依赖方向。

- `DEV-M0-W2` 根 intake 验存不可变输入，互斥 rollover/read snapshot。`packages/contracts/scripts/generate-contracts.mjs` 只编译锁内一致快照，拒外部 `$ref`、版本或双哈希漂移、手改生成物，保留 `x-unique-by`。校验器按 schema 懒编译，限量报路径和关键字，不回显正文。
- `DEV-M0-W3` 仅 `apps/api/src/runtime-config.ts` 在 Fastify 构造前验 profile、auth、bind、port、构建版本并脱敏。历史限 `formal-dev|test + AUTH_MODE=mock + 127.0.0.1`，现见[运行配置](reference-api-runtime-config.md#1-单一-profile)。仅导出 `startApi()` 和 `close()`，禁自动 HEAD。
- `DEV-M0-W4` 仅 `packages/database` 管 DDL 切分、不可变 SHA 目录、`customer_agent_meta.schema_migrations`、固定 advisory-lock key、事务及后验。生成器验上游可执行段无重漏。每段与账本行用传入的同一已连接 `pg.Client` 同事务。API 启动不调迁移，运行池无 owner 能力。
- `DEV-M0-W5` runtime-config 仅在进程内传本机 PG 配置。`apps/api/src/service-repository.ts` 独占 pg.Pool、schema 指纹、single-flight deadline、错误归一和幂等关闭。`runtime-diagnostics.ts` 只报稳定脱敏词。`GET /health` 不查依赖。`GET /ready` 单次只读验库、PG15、schema.v1.12、8 函数与 2 视图的可信检索依赖摘要、pgcrypto.digest 扩展归属、runtime/login/definer 双向边界、参数 ACL、库与全部用户 schema 的表列函数有效 ACL。非 owner 的 public CREATE 或超时成功均拒绝。auth/storage/content 仍 not_ready，监听不代表业务就绪或激活。

- `DEV-M1 W0/W1` 从 v1.12 只追加 0010，v1.13 仅换 search projection 和 schema comment。API 加进程内 opaque mock session、成对 mock header、策略读及 Owner 写。创建池和 Fastify 前核对异登录同库、总连接预算及 HMAC 分域。管理写前逐次验登录、app_content_admin、cs_ai_definer、set_policy_flag 定义与 ACL，漂移即拒。异常脱敏 500，空、坏或超大 JSON 及不支持媒体返回 400。
- `DEV-M1 W2` v1.14 的 0011 只加 ready-no-hit 上下文，旧账本仅补缺失后缀。SearchRepository 单条参数化 SQL 取范围快照，来源、平台、商品及有效期门禁归库。search-decision 取代 bigram AND + ILIKE，管相关性、确认/断言冲突和 Top 3。SearchService 映射公开字段。/v1/search 当时已有鉴权、输入门禁、脱敏/HMAC 与稳定错误，临时 503 后由 W3/W4 接线。
- `DEV-M1 W3/W4` EventRepository 管 PoolClient 事务和事件状态。事件、待办、运营、资料导入与发布共用 `apps/api/src/repository/idempotency.ts`。只读查询未命中后才能申请写入资格，只有获得版本号的申请才能在原连接、原操作和原持有者下完成写入。各调用方仍负责事务、重放校验和 200 或 202 状态码。合成搜索同事务检索、记 query_events、候选四元组及 idempotency_complete，文本 suppressed。拒来源先回滚再换连接审计，禁原文和定位符。Adoption 唯一键首写生效，adopted 只表示已复制。Escalation 非终态，按 query/action 读稳定事实。仅检索成功而单独 telemetry INSERT 不可用才报零事件 collection_disabled。

`G1A-E0 T1～T3` 只存在于 API 测试支持目录：读取器要求仓外绝对规范路径、0700 根目录、0600 当前用户普通文件、固定四成员、无软/硬链、大小/LF/canonical JSON、仓外 manifest SHA-256 锚点、与实际 ID 清单绑定的 comparison manifest hash、DLP/独立性 EVD 和 20+12+18 冻结分母；装载器在一次性 PostgreSQL 15 中用正式 question/governance hash 与四域 source gate 做事务内后验，任一失败整批回滚。runner 以 `REPEATABLE READ READ ONLY` 事务调用同一 `SearchBackend/SearchRepository`，保持 HTTP、事件和桌面不参与。Node 网络守卫的观察面显式为 `NODE_TCP_FETCH_GUARD_ONLY`，`process_guard_attempts=0` 不能冒充宿主级零出站或 OS 沙箱；成功或失败都必须关闭 client、停止集群并删除临时目录，内部报告保留聚合及逐题候选观测；输出通过版本化安全交付合同。T3 仅自动评估 `expected_search_action`，其候选结论写入 `search_action_result`；`downstream_action` 在 T5 前保持 `NOT_EVALUATED`，因此整体 `decision` 不得提前通过，硬失败还会使受控包命令非零退出。该实现不进入 `apps/api/dist`，纯合成结果固定为 `NOT_SIGNED / NOT_EVALUATED`。

`负责人承接 B1/B2` 接收固定 source Git 的 OpenAPI 1.12.0 / schema.v1.15，根接收器校验版本和双路径的封闭配对。生成器保持 0001–0011 不变，把六段 owner 增量提取为一个原子 0012；数据库后验涵盖新增两表、NOLOGIN 登记角色及函数/触发器/ACL，API readiness 把四个新增搜索依赖加入受信摘要。登记能力不授予 runtime；输入与 loader 由下述 B3 接续，真实准入仍由后续独立切片负责。实施证据见 [B1/B2 记录](plans/2026-09-06-owner-contract-consumption.md)。

`负责人承接 B3` 仅扩展测试支持链：闭合 v3 第五文件和独立外部记录/主体锚点；内容身份模块统一 canonical JSON、审核前投影与最终摘要。loader 使用实际来源确定 tenant，在同一事务以登记角色写入，再由数据库独立校验实际内容和完整 scope，失败整批回滚。owner 评测采用 `READ COMMITTED READ ONLY` 保持来源/撤销 fence，v2 行为不变；未新增生产 API、runtime 权限或桌面接入。验证见 [B3 记录](plans/2026-09-06-owner-acceptance-loader.md)。

## 3. 窗口和安全边界

`window-role.ts` 读 `?role=`。`OverlayRole` 仅 fox、query，用 `index.cjs`。其余各用同名独立 preload。

| RendererRole | Renderer | 主要能力 |
| --- | --- | --- |
| fox | FoxApp | 拖拽、贴边、快捷键和打开 Query |
| query | QueryApp | intake、旧 BM25/hydrate 或未登录 S0 查询，复制、测量、缩放及打开 Dashboard / SOP |
| dashboard | DashboardApp | 只读发布目录，保留旧 SOP 与待办。旧资料走 `dashboard:content-parse` 后导入发布，无独立 import IPC。禁 latest.yml，无 dashboardAnnounce 或 dashboardDesk。见[装配](#桌面查询与工作台装配) |
| login | LoginApp | 飞书与账号选择，隔离 session，排除于 `trustedContents()` |
| sop | SopApp | 流程投影。Main 按 v12 办理实例分派窗口、缩放及书签，只发自身主帧。打开 Dashboard 收起 SOP，保留进度 |

受信窗口均用 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`。协议见 `shared/overlay-events.ts` 与 `shared/contracts.ts`。先定义窄通道、校验与失败返回，再接 UI。

API 默认在认证和岗位检查后拒绝无店铺范围的旧查询统计、优化待办、不准反馈、SOP 目录与维护、话术修改及下架。仅 `test` 显式注入隔离合成依赖才可调用。新版发布、查询和复制沿用资格与权限链。

Dashboard 禁用 overlay 的 `customerAgent`（搜索、登录、复制、不准反馈）、通用 IPC 和 Node 权限。旧待办仅 list/start/close。`dashboardOps` 提供检索账、SOP、话术下架、软件目录和下载页入口。Main `dashboard-ops-loop.ts` 消费冻结 HTTP 合同。

## 4. 数据边界

下图沿用旧切片 165 / v1.17，当前版本见页首及 [P2 交接](reference-content-intake-p2-contract-handoff.md)。

```text
SYNTHETIC_SCRIPTS → 本地 searchScripts → Query view model → copyText → 系统剪贴板

dashboardWording.list → snapshotCatalog (matchesLease) 或磁盘 hydrate → 话术库
dashboardOps
  ├─ scriptDelete → pending_review 下架
  ├─ SOP catalog/import/patch/delete
  ├─ metrics/retrieval、metrics/question → 概览 KPI
  └─ software/releases → 同步软件目录
dashboardIteration → iteration-tasks → 概览待办
dashboardContent → parse / publishDraft (import-then-publish) → 内容管理
productSearch.reportInaccuracy → POST /v1/inaccuracy-reports

contracts/upstream/customer-agent/<contract_set_id> (VERIFIED_NOT_ACTIVATED)
  └─ packages/contracts 生成 bundle.generated.yaml、openapi.generated.ts 及 165 个运行时 schema
     ├─ HealthResponse → API GET /health
     └─ Ready/NotReady → API GET /ready

PG15 v1.17
  ├─ app_runtime → readiness / search / events / import / announce / iteration-tasks / ops-loop
  ├─ 隔离 app_content_admin → policy / publish / rollback
  └─ 独立 auth / worker / review 池 → 产品会话 / 导入处理 / 审核质量门

/v1 合成事务 search + events、auth adapter（D1 会话与 D2 search/copy）禁 renderer 直连

仓外 G1A-E0 → 测试 verifier → 临时 PG15 → 同一 SearchBackend
  └─ 零事件，仅交付脱敏聚合报告（NOT_SIGNED）
```

无产品会话时，工作台写口关闭。

S0 未登录时 `search-service.ts` 用本地 n-gram 返回 `RankedScript`。合成登录后 Main `ProductSearch` 用仓外 BM25、RRF 和可选 MiniMax，有 hydrate 不调 `/v1/search`。见[桌面语义检索](reference-desktop-retrieval.md)。正式衔接经 Main adapter 和正式服务，禁止将 fixture 写入正式表。

[合同交接](reference-content-intake-p2-contract-handoff.md)保留兼容规则。以下均已接收，静态接收不执行 SQL 或代验账本。

- `customer-agent-contract-set/v2`（`e35c0c0`，1.21.0/schema.v1.23）增九件运行伴随输入至十二件，逐件绑源 Git、安装清单、外层 SHA 与消费锁，暂存件须同已验 manifest。只读 `runtime_sources`。生成器验前 32 段后追加 0033，仍 VERIFIED_NOT_ACTIVATED。
- CSV v3（`adbc7b1`）14 件，验来源 SHA、独立冻结及批准，拒浅克隆。0034 只追加冻结 CSV 增量。
- v4（`db6ba13`）16 件，保留 CSV 安装及十项依赖，新增清单和 ACL。0035 同事务验前 34 段物理状态、授权、记账及后验，失败整体回滚。

`scripts/customer-agent-contract-set.mjs` 独占接收复核，成员、commit、字节数及 OpenAPI / DDL SHA-256 均须一致。验证后 `packages/contracts` 生成并检查组件，不改消费锁，`runtime_activated=false`。API 读 provenance 和 HTTP 校验器，D2 Main 用运行时校验，shared 只导类型，renderer/preload 不加载合同运行时。

`/v1` 合成身份、导入审核发布、公告、Search + Events、coach/owner 待办 list/start/close 与 1.14.0 ops-loop 已实现。D1 会话与 HTTP、D2 查询复制、不准落库及 `dashboardOps` 共用产品会话（APPROVED）。`approved_redacted/pilot_recorded` 和正式激活另批。已有飞书登录 provider，P2 组织观察、登记刷新与 writer 由 src 独占，仅合成 host 装配。直发无审批 transport，历史审批仅读取和约束失效。

## 5. 测试和验证层级

### 5.1 统一架构手写合同（ARC-01）

`packages/unified-contracts/src/index.ts` 是手写跨模块合同的唯一所有者，拥有 branded `UserId` / `SessionEpoch` / `ReleaseId` / `OperationId` / `QueryId`、`AccessDecision` 及其三个最小投影、`QueryOutcome`、`OperationEnvelope`、`ReleaseSnapshot` 和 `OverlaySnapshot`。`packages/contracts` 仍只拥有冻结上游 OpenAPI 的生成资产；两者之间的消费必须经过显式 adapter。

`ROLE_CEILING_POLICY` 是 role、business actions、allocate、delegate 和 import-parent 上限的唯一策略源，形状与值镜像 `content_intake.role_ceiling`；`AUTHORIZATION_MATRIX` 从它展开，`grants-manage` 与 `accounts-manage` 也只在 `mayAllocate` 时派生。`packages/unified-contracts/scripts/generate-policy-artifacts.mjs` 生成 JSON 矩阵和数据库 role-ceiling seed，`check:generated` 以字节级比较拒绝手改漂移；静态测试读取 `0057_role_ceiling.sql`，同时校验实际列、`role` 主键和角色值。数据库仍是运行时授权权威，生成 seed 不代表已应用，也不授予 renderer、Query 或 Dashboard 额外能力。Query 只消费 `QueryAccessView`，Dashboard 设置只消费 `DashboardSettingsView`，管理员操作才消费 `AdminAccessView`。

操作状态的 owner 保持在手写合同包内；API 后续实现负责持久化和恢复，必须遵守 accepted → running → committed/unknown 等显式转换与精确回执规则，`expired` 是显式终态。SOP branch 必须绑定 decision source；Scope、release index 身份和 content Top 3 的唯一排序/复制句柄也由本包验证。overlay 快照由桌面 adapter 按 epoch 和 generation 消费。本 PR 只验证合同边界和纯函数，不宣称下游 UI、API、数据库并发或真实业务数据已接线。

### 5.2 统一操作顺序验证（FOR-01）

`.cursor/skills/verify-unified-operation-ordering/models/operation-ordering.mjs` 对 ARC-01 的手写操作合同做有限状态穷举。模型直接导入 `OPERATION_TRANSITIONS`、`classifyOperationReuse` 和 `parseOperationStatus`，只拥有事件交错与不变量，不维护第二份状态转换或复用策略。它覆盖授权检查、命令受理、撤权、写入、accepted/running/unknown/committed 重复提交、未知提交、状态读取、恢复和全部终态，并要求源码/Actor/Command/RequestHash/SessionEpoch 绑定、至多一次已提交效果及终态原回执重放。受理只在撤权前可达，witness 记录真实事件顺序；写入效果后丢失持久回执可从 `running + effects=1 + durable=none` 到达 `unknown`，恢复在读到持久回执前保持 `unknown`；查询后仍无终态才可过期，持有持久 commit 回执不得过期。

该模型证明的是有限合同状态机，不证明 PostgreSQL MVCC、网络分区、COMMIT 中途进程死亡、文件系统持久性、HTTP 或 IPC。真实 PostgreSQL 15 的请求时授权线性化由 `pnpm test:seat-administration-revocation` 验证：检查成功后撤权的已受理命令可以完成，撤权后开始的新命令必须被拒绝；授权生命周期另由 `authorization-reachability.integration.test.ts` 深度五的穷举回放验证。ARC-01 当前只有合同，没有产品 operation store，因此上述真实回放不冒充 envelope 已接入运行时。

`receipts.json` 以 SHA-256 绑定模型、合同、消费者、迁移、命令结果、环境和状态数，并对 unified 与 seat 回执执行精确来源清单，递归核验其来源哈希。`verify-manual-identity-with-basefix.mjs` 是 BASEFIX 文件的唯一所有者，持有固定 commit、文件 SHA-256、单文件范围和九文件 38 测试预期；unified 来源清单明确排除该文件，发现重复所有权时 fail-closed。检查器对缺失或删除声明的回执、来源漂移 fail-closed；它要求 `syncCommit` 是受测 head 的祖先，且该提交之后只允许两个回执文件变化。BASEFIX 不在测试树中时，正式入口创建临时归档并只替换该测试 blob；BASEFIX 已在祖先中时，入口运行当前 tested head 的真实测试文件，使后续迁移验证组合行为而不是旧快照。缺提交、错误祖先关系或结果不是精确 9 文件 38 测试都失败。运行时可生成机器可读报告，绑定精确 tested head、witness 路径、七个负向控制、BASEFIX blob 与 tested file hash、实测结果和错误数。改动受测源码后必须先重跑再更新证据；FORM 本身不修改陈旧测试。

### 5.3 桌面 overlay 单一状态所有者（OVL-01）

Query 手动展开尺寸由 overlay 状态机保存并应用到后续结果。renderer 发送有序手势的方向和相对位移，Main 从原生起始 bounds 计算并回传实际尺寸。详见[缩放合同](reference-desktop-contracts.md#4-query-实测布局与缩放-ack)。

`apps/desktop/src/shared/overlay-machine.ts` 独占 Fox / Query 的生命周期、内容阶段、活动窗口、handoff 身份与模式、焦点、布局与缩放序号、拖动及收尾身份、会话及窗口代次。纯函数 `applyOverlayEvent` 返回 `applied / ignored / rejected`、新状态与 `NativeEffect[]`。

- **交接。** Query 模式确认可晚于展开。overlay preload 首次注册 `onOverlayCommand` 后发 `overlay:query-subscribed`，不缓存命令。Main 仅受理可信 Query 主帧，按当前开关意图交接。迟订阅重放 opening 原始 `prepare-search`，保留动画起点，不重开已关窗口。
- **只读投影。** Main 向两窗发布同一 `OverlaySnapshotProjection`。ARC-01 `@customer-agent/unified-contracts` 定义、构造并校验 `contract`。桌面补充内容和发布序号、焦点、拖动、Fox edge 和快捷键。顶层及 handoff、layout、drag、session、settle、Fox、shortcut、rect、pending-open plan 均验精确键。renderer 不另存交接或布局真值。缺快照时 Query 不造身份，不报 UI、布局或发布。
- **事件。** `overlay:event` 只收可信主帧的封闭类型，含帧观测。报告自带发起时的 session epoch、generation、window generation 和 content revision，发布变化另带服务端单调 `releaseSequence`。Main 不补身份。拒绝旧代、旧交接、旧布局、旧拖动和旧内容事件，含 blur，禁止倒退发布和提交旧屏 bounds。换会话经 typed work port 取消查询和复制、清空内容并复焦存活 Query。重建仅接受窗口代次加一，保留发布并作废旧 ACK。
- **内容。** 仅 `RESULTS` 或 `COPIED` 能进入 `COPIED`。空问题、命中、空结果和错误可重置活动内容态，revision 递增。
- **副作用。** 仅 `overlay-controller.ts` 按 reducer 的 `NativeEffect` 执行窗口、焦点、bounds、timer 和 renderer 命令，含 Query 再激活、显示锚点、布局 ACK 和快捷键状态。事件被拒不改布局、不 ACK。原生回退缩放完成后 Main 发 `LAYOUT_FALLBACK_APPLIED`，reducer 再给 `SEND_RENDERER_COMMAND`。嵌套 effect 全部执行后只发一次快照。快照不触发转换，不重排已消费的超时。
- **超时。** 交接、布局、拖动按创建时会话、代次和窗口身份回到 reducer 判定回退。布局另验序号与内容版本。重试、关闭或旧代 timer 不能补发命令。原生拖动、显示器协调及收尾绑定会话、窗口与 drag generation，生命周期或拖动换代后停用旧 timer。

帧指标绑定完整 origin 身份及命令 kind/id。`coldMs` 取首个完成观测的回调耗时，从 Main 发送至 renderer 回调，不代表绘制完成。

```text
unit          纯函数、协议、脚本和安全门
  ↓
component     React 状态、焦点、拖拽、可见反馈
  ↓
e2e           Electron 窗口与多进程链路
  ↓
manual        真 macOS / Windows、Stage Manager、Dock、签名与合成器
```

`pnpm help:dev` 列命令。`pnpm test` 跑合同、API、桌面单元与组件，不含 Electron E2E。`pnpm check` 是非设备总门，含候选产物生成与扫描。`pnpm test:g1a:e0` 只用合成输入，`pnpm test:g1a:e0:package` 须已获仓外包与 manifest SHA 授权。

自动化 renderer 点击不能冒充真实 WindowServer、Dock、Stage Manager 或 Windows 合成器证明。真实设备门禁继续列在 [如何验证桌面 Demo](how-to-verify-desktop.md)。

## 6. 生成物与清理边界

`pnpm clean:generated` 只清派生产物，含 `apps/api/dist/`、`release/local-unsigned/`、`release/m0-formal-runtime-candidate/`（W6，`pnpm artifact:m0:build` 重建）和 `apps/desktop/` 下的 `out/`、`test-results/`、`playwright-report/`、`node_modules/.vite*` 及 `build/icon.png`、`icon.ico`、`icon.icns`。图标由脚本或打包重建。

根与各包依赖仅归档时用 `pnpm clean:deep`。`.codegraph/` 不入库。忽略只读参考 `clawd-on-desk-0.15.0.zip`，禁止复制资源进仓。

`pnpm workspace:check` 按逻辑字节核对源码输入、冻结合同、冻结证据的分组及总额。上限见[检查脚本](../scripts/workspace-hygiene.mjs)，[历史预算](../evidence/qa/intake-size-closeout/README.md#批准后的正式预算检查)保留原口径。根门面禁版本，`.gstack/package-json-path` 只指向 `apps/desktop/package.json`。清理遇未知路径或符号链接即停。

## 7. 当前架构评价

[目录归属](#2-目录归属)区分合同、迁移、API host、检索与事件事务、内容、桌面、E0 runner 和生产栈 supervisor。runtime/admin 分池分登录。renderer 权限不变，`runtime_activated=false`，仅合成。`pnpm check:architecture` 历史记录均为零违规，`4739c39` CI `37024571842` 检查 303 文件，统一工作台 389，2026-10-14 `4a22c6b` 为 438。

- ARCH-01 管依赖方向，ARCH-02 抽取 `@customer-agent/retrieval-core`，ARCH-03 分离 API runtime/config/features，ARCH-04 分离桌面平台、查询视图模型和组件。桌面检索 adapter 管领域字段与发布租约，`server.ts` 组合路由与合同。
- [OVL-01](#53-桌面-overlay-单一状态所有者ovl-01) 只收口 overlay 决策。`FoxApp.tsx`、`QueryApp.tsx` 读快照，后者仍管查询命令及内容。查询传输、SOP、API 和数据库归属不变。
- `DashboardApp.tsx` 管导航、侧栏四阶段和拖宽。`DASHBOARD_MODULE_IDS` 对应工作台、内容库、SOP、资料审核、设置。`IntakeManagement` 支撑摘要和审核，`IntakePermissions` 区分授权与账号，`IntakeLibrary` 常驻。旧 SOP 读当前会话树。FAQ 与远程工作台经 `dashboard:workbench-mode` 读手动流程入口，办理在 Query。无来源时写「使用记录还不能在这里看。」。知识库、本机草稿及对应 IPC 已删，保留原文件且不读写。见[资料页与设置页](reference-intake-pages.md)。
- `shared/fox-presence.ts` 管姿态、截止和几何。`renderer/lib/fox-presence-runtime.ts` 管 DOM、`setTimeout` 和 `Date.now`，禁止 Main、preload 导入。

[叶子模块合同](reference-extracted-module-contracts.md)列输入、输出、协议和测试，非跨窗公共 API。合同运行时、迁移控制面和安全边界 RFC 仍为 `DRAFT · 等待第二个真实消费者`，暂不抽公共包。本机 CodeGraph 索引不入库，按 `AGENTS.md` 选择索引或定向搜索。

工作台侧栏、键盘导航、标题和挂载由同一份可见页面列表驱动。内容库只有在读取成功且仍有效时才显示分类、正文和条数。查询窗和内容库共用店名显示规则，仍各自持有选择和资格。Main 的 `retrieval-file.ts` 负责仓外路径校验与同目录原子替换，索引、向量、发布快照和检索统计分别负责自己的文件格式。

## 相关文档

- [第一次运行客服话术浮窗 Demo](tutorial-first-run.md)
- [如何验证桌面 Demo](how-to-verify-desktop.md)
- [桌面合同](reference-desktop-contracts.md)
- [桌面语义检索与检索内核](reference-desktop-retrieval.md)
- [抽取叶子模块合同](reference-extracted-module-contracts.md)
- [失败安全说明](explanation-failure-safe-lifecycle.md)
- [API adapter 衔接](reference-api-adapter-handoff.md)
- [Application API 启动配置与拒启矩阵](reference-api-runtime-config.md)
- [`@customer-agent/contracts` 使用与边界](../packages/contracts/README.md)
- [`@customer-agent/api` 使用与边界](../apps/api/README.md)
- [`@customer-agent/database` 使用与边界](../packages/database/README.md)
- [可复用能力 RFC：合同运行时、Migration 控制面与安全边界](rfcs/README.md)

B4 的 `apps/api/tests/support/g1a-e0/assemble-package.ts` 拥有仓外规范化输入到唯一新 v3 包的派生、完整读取校验与失败清理；复用 content-identity 和输入读取器，不拥有批准签发、真实资料抽取或评测运行。操作入口只在显式环境开关下执行，留在 test-support 边界内，不进入 API 产物。详见 [B4 实施记录](plans/2026-09-06-owner-package-assembler.md)。


### 离线报告交付的唯一所有者

`apps/api/tests/support/g1a-e0/report-contract.ts` 拥有失败码、冻结阈值、搜索结果状态映射、报告类型、输出字段校验、标识哈希化与逐题/分层/聚合一致性；评测器拥有搜索执行和实际观测，runner 拥有 PG 生命周期与清理。合同只在 test-support 使用，不进入 API dist，也不新增 HTTP 或 renderer 能力。

链路为 `verified package → actual PG runner → serializeG1aDelivery → G1A_E0_DELIVERY line → read-g1a-delivery.mjs → host exclusive save/readback`。正文和包内原始标识不会进入新 stdout；完整报告仍保持 NOT_SIGNED，下游动作只是期望且未执行。失败报告在正常清理后可以导出；清理失败则不输出可消费报告。

交付格式、读取方式及兼容边界见 [API 说明](../apps/api/README.md#安全报告交付)。外层操作器只拥有批准、宿主沙箱、进程、0600 排他保存与恢复；不读取 TS 源码推导 enum，也不重算业务结论。旧操作器与旧证据冻结，新候选必须使用匹配的新消费者，不把旧真实运行配置自动切换到未合并代码。


### T1 身份所有权

`runtime-config.ts` 唯一解析显式产品会话配置和三池总预算；`server.ts` 组合受控提供方与身份服务，失败时不建 mock。`AUTH_MODE=feishu` 且配了 loopback 口令 origin 时，`workforce-identity-provider.ts` 组合飞书 OAuth 与口令一次性 code；`feishu-identity-provider.ts` 只拥有飞书 authorize/token/user_info：`user_info` GET 跟随 HTTPS 跳转到 `open.feishu.cn` / `accounts.feishu.cn`（空或非 HTTPS 失败关闭），token POST 保持 `redirect: error`。Feishu user_info 姓名先经进程内一次性交接；`product-auth-service.ts` 在 `app_backend_auth` 能力内按 binding 更新既有 `app_users.display_name`，姓名失败不阻断登录。`product-auth-service.ts` 同时封装持久登录、会话、最小数据库角色和关闭；`synthetic-identity-provider.ts` 仅拥有 mock 合成 wire。合成身份服务和独立口令服务通过 `scripts/synthetic-stack/password-identity-routes.ts` 共用密码登录、首次改密和密码码兑换。口令文件模块拥有两者使用的凭据索引。登录窗的窄 IPC 和完成边界见[坐席首次使用账号登录](reference-intake-pages.md#坐席首次使用账号登录)。`product-auth-routes.ts` 拥有封闭 HTTP 输入、静态完成页、错误响应和固定限流窗口。现有 auth/search/event/policy 路由统一等待异步认证；renderer 不直连；D1 Query 已通过窄 IPC 使用产品会话。

### D1 桌面产品会话所有权

`main/product-session.ts` 管 token、epoch、PKCE、退出和过期。`product-http.ts` 限 loopback 或公网 HTTPS 主机名及请求预算。`product-session-store.ts` 按 apiOrigin 分存 safeStorage 密文。`product-login-window.ts` 管登录选择器、allowedLoginUrl 外开及账号 callback GET。`product-ipc.ts` 绑 sender 和主帧。preload 校验 shared 脱敏投影，Query 无 token。默认 S0 本地搜，旧接入用 D2，失败禁退 fixture。

### D2 桌面候选与复制所有权

`main/product-search.ts` 按 sender、sessionEpoch、generation 绑候选，取消、换身份或销窗失效。验平台、商品范围、时效和占位符后复制，再调 adoption，分报结果。`product-search-ipc.ts` 仅 Query 主帧可查、取消、复制、escalate 和 terminal。接入时禁 `copyText` 任意正文入口。仅展示原文和类别。

### D3 桌面公告租约所有权

`main/product-announce.ts` 管 current、snapshot、ACK 和 sessionEpoch 离线租约。renderer 只见脱敏发布。ACK 不续租或标读，失效清候选。查询中或已有结果时，source_gate 和 unavailable 进 ERROR，分别提示「内容暂不可用，请联系话术师核实」「服务暂不可用，请重试」。空闲时静默回 SEARCH_INPUT。仅 expired 提示「当前版本已失效，请重新核验」。

### D4 桌面合成求助入口

「没找到可用话术」可复制联系方式或开隔离求助窗。opened 只记入口，状态限已打开入口、已复制联系方式和待核实。`POST /v1/events/escalate` 非 terminal，明确离开才记 no_hit_exit。

### D5 合成整链

`apps/api/tests/backend-runtime.e2e.test.ts` 串联 PG15 导入、worker、审核、发布、回退和 loopback 桌面会话、公告、查询与复制。回退旧候选 STALE，退出清空会话。无 Dashboard 或跨仓 runner。


`content-intake/transaction.ts` 是唯一内容事务 owner，直接调用冻结 `intake_runtime.lock_product_session`；ZA003/SESSION_UNAVAILABLE 映射为未授权。各业务 owner 可注册事务内最终不变量检查，但不得自行 COMMIT；最终事实/最早截止仍由事务 owner 复核。

统一检索在路由准入和取得事件事务执行权后分别读授权。0093 PG 会话只复用 SQL 计划，按当次主体、动作、时间与快照查祖先授权、角色上限及店铺。0094 优化 `revisionSeed` 有序 JSON，摘要仍含撤销记录，来源与范围按当前有效性判断。

ACL-01 的 `installAccessAdmission` 认证主体，一次 `content_intake.access_snapshot` 取 facts、role、policy/store 版本、有效 source、allocation 和 account 能力。handler 以 `requestActor` 复用认证 DTO。`/v1/access/query`、`/v1/access/settings`、`/v1/access/admin` 各返最小投影。revision 或 deadline 变化使 Dashboard 本机投影失效。PG 的 `authorization_sources`、`authorization_deadline`、`seat_administration_allowed` 和命令事务决定能否写入。

ACL migration source 为 `packages/database/overlays/0082_access_evaluator.sql`，SOP migration source 为 `packages/database/overlays/0083_sop_pipeline_projection.sql`。INT-SCHEMA 已将两份 source 按 0082、0083 排序接入运行时迁移链，并由现有 generator 生成 manifest、catalogue 与每段 physical/ACL 校验 pin。`packages/database/migrations/0082_access_evaluator.sql` 和 `0083_sop_pipeline_projection.sql` 只在 source 前增加标准来源头，source 正文保持不变。

SOP 单行删除合同已随批准的 schema1.28/0040 版本化接收，应用消费者仍留显式合成实验：`packages/content-intake/src/sop.ts` 唯一产生 `rowBindings`；治理候选拥有持久行映射与新版本删除 SQL；`apps/api/experiments/sop-row-deletion/consumer.ts` 只在显式合成测试装配中复用事务、资格、回执和提交后预览变更。`linked-preview.ts` 拥有预览数组别名与候选版本，解析成功登记版本、删除回执按版本及剩余行集合投影，空态也保留版本屏障，晚解析和旧回执不得改新版本。实验私有回执还绑定冻结材料的输入对象，删除只从该对象暂存字节生成独立候选预览，保留未删除图片且不修改既有发布别名。`trusted-stage.ts` 是同一实验的可信解析入口：从已采用对象读真实字节并校验摘要，复用唯一 SOP parser/material 构造，经已接收后继窄函数在同事务写候选、词项、job、完整行和媒体。新解析行显式列入 `freshRowIds`；继承只接受精确发布谱系与完整行／媒体映射；本轮持久候选逐张验证系统附件，不再因缓存为空拒绝继承。缺文件或错误摘要仍明确拒绝。图片字节读取在内容锁外完成，最终事务重新核对同一份行／媒体快照与资格；validated 恢复只取该 job 自己未采用的预约描述符，经已有带锁释放能力清理冗余副本，未知提交继续保留。预览在 COMMIT 前暂存输入、确认成功后采用，明确回滚只清本次暂存，未知提交保留。旧冻结 DELETE/204 未改；正式 HTTP/Main 与运行装配未接线，不从实验导入生产；持久字节读取仅在本轮候选实验显式装配。删除后重用由同一候选维护不可变删除事件：parser透传声明版本优先/无列hash的内容版本，新job不算新版本；旧版删除屏障不因新版本恢复当前媒体状态而消失。本轮后继候选将候选／发布媒体关系键补入 row_id，发布谱系的语句级触发器同事务写完整图片关系，图片原物理对象继续去重。正式0040已完成容量、并发和相关合成回归；HTTP/Main接线、生产装配及当前增量审查仍须各自完成，不由合同接收替代。

`content-intake/runtime-pool.ts` 管四用途连接的 SET ROLE、assert_purpose、借出失败销毁与关停。配置由调用方传入，不建角色或读环境凭据。business 和 usage 分池建服务，worker 仅管失败收尾和报告容量。组织池按冻结 schema/mapping 验绑定、观察、写入及恢复。

`shop-directory.ts` 复用内容事务和 ProductSession。会话锁后 prepare 有界目录，finish 和截止均通过才返回。Main `content-intake-access.ts` 读齐分页，核对 shopId 集合等于授权 shops。失败留编号及提示。Query 只显示名称，同名附 ID，无授权或 IPC 变化。

`purpose-runtime` 用完整迁移、四个低权 LOGIN 和合成组织登记、观察、写入验证业务、usage、worker，无 SQL 改写或重复安装。历史实验固定 32 段。[合成接入](../evidence/qa/intake-parallel-recovery/runtime-formal/README.md)与[正常装配](how-to-develop-content-intake.md#运行接入准备与并行边界)各自核验，上线另批。

`main/content-intake-catalog.ts` 管 Dashboard 店铺、商品和场景选择、完整分页和失效。`ContentIntakeUsage` 实例独立于 Query 资格、选择与复制句柄。仅按本次资格的唯一 source→domain 映射归域，重复、缺失或超限整组拒绝。`content-intake-catalog-ipc.ts` 限 Dashboard 主帧 current/command，销窗释放。preload 无 URL、身份、资格或复制能力。`IntakeLibrary` 的单一视图限当前条件，正文失效清空，名称失效留编号，不表示全库、公告已读或同步完成。上传选择器展示 discovery 权限投影中的来源域。[工作台验证](../evidence/qa/intake-unified-workspace/README.md)。


`packages/content-intake/src/csv.ts` 隐藏UTF-8/CSV语法、固定23列、来源逐记录绑定与预算；`faq-rules.ts` 单一拥有FAQ/问法业务约束，runner在隔离子进程按受信模板选择CSV/XLSX并核对返回policy。`apps/api/src/content-intake/input-format.ts` 单一拥有登记template/rule/mapping/structure到MIME、context和逻辑selectedSheets的映射，由files/service/material消费。Main只拥有原生有界读、原字节及未知请求重放；renderer不提供路径、MIME或解析结果。CSV采用运行依赖csv-parse7.0.3，不新增服务或生产注册。实验目录仅保留合成模板与历史说明；实际验证见[CSV接入](../evidence/qa/intake-csv-runtime/README.md)。

SOP 持久图片候选由原 `content-object-store.ts` 拥有私有 obj 文件与独占文件锁，`experiments/sop-row-deletion/media-lifecycle.ts` 拥有同任务稳定预约、持锁重核、写入登记及失败清理，治理候选窄函数复用原 objects/object_reservations 容量账本。文件锁不随 DB 断连释放；所有附件写入及通用回收共用它，锁作用域结束前等待真实 I/O 完成。未知提交、锁竞争及崩溃残锁保守保留计费，不做自动 TTL 清理。`persistent-media.ts` 只读取绑定会话／租约的行级图片元数据及单张已授权文件；`usage.ts` 继续唯一拥有会话、当前权限、租约、适用性与最终截止核验，先过滤行再对可见图片去重。图片读取分为授权选取、锁外读文件、返回前重新选取三步，第二个短事务核对同一图片及最早授权截止，避免持有全局内容锁等待磁盘。内部 payload ID 不进 HTTP，列表不携带字节，文件坏损不能回退内存缓存。生产 factory 不注入这个实验 reader；旧调用默认内存 reader。

### SOP pipeline source and release projection

`packages/content-intake/src/sop-authoring.ts` owns the normalized authoring workbook model, graph validation, authoring preview metadata, and release-fact materialization. `sop-wps-image.ts` owns WPS `DISPIMG` extraction. It accepts only safe internal PNG, JPEG, or GIF relationships, applies archive and media budgets, and returns no partial images after an error. The six normalized sheets own scene, step, branch, message, resource, and search-entry facts. Gate-B node IDs stay unclassified until the workbook supplies an explicit node type.

`packages/database/migrations/0083_sop_pipeline_projection.sql` is the SOP source migration. `publish_sop_release_facts` writes the normalized release tables and immutable `sop-release-v1` projection in the caller's transaction. The shared migration manifest and catalogue stay with INT-SCHEMA, so this branch does not generate them.

`apps/api/src/query/sop-pipeline.ts` consumes only that immutable projection. It classifies SOP ownership before ranking, requires the complete order in `sop_release_severity`, returns the ARC SOP outcome shape, and never mixes ordinary content candidates into an SOP result. `apps/api/src/content-intake/sop-source.ts` parses the persisted projection at the database boundary. `publication.ts` exposes the same-transaction publication seam.

`apps/desktop/src/shared/sop-pipeline.ts` owns the earlier pipeline projection and `SopPipelinePresenter` owns its copy authority. These are separate from the explicit query transport below; neither an approved contract nor a synthetic consumer activates the production runtime.

正常 v11 查询由 `sop-unified-query-operation.ts` 复用 `content-intake/usage.ts` 的当前资格 owner，在同一事务提交 versioned permission facts 绑定、独立 query lease 与既有 receipts。`sop-unified-query-facts.ts` 拥有显式 synthetic 来源字节/version、公共事实文档解析和原 publication provenance 校验。`sop-owner-reviewed-query-facts.ts` 拥有受控负责人文件事实登记，`0090_owner_reviewed_sop_query_facts` 保存原件、转换件及确认人的私有字节证据，并复用会话、来源权限、CAS与回执。`sop-unified-query-context.ts` 拥有候选分组与权限闭包，`sop-unified-query-validation.ts` 复用 B 图校验并集中 C/D 共享安全约束。完整原图先验 digest，再按 B selection 投影媒体，保留 original digest。受限 SQL 登记在正常 `0086_sop_unified_query`，旧83候选保持隔离。D 历史 continuation 从锁定 active 行取得原 release，使用同一纯图/事实校验及私有完整媒体 descriptor，历史 issuer 由 D 拥有。验证见[独立 SOP 查询验证](how-to-verify-sop-query.md)。

`apps/api/src/sop-continuation.ts` 拥有 D 的 live action 校验、锁外真实对象读取及返回前重验，`sop-continuation-action.ts` 仅校验冻结图上的 edge 与 copy EntryRef，Main 仍拥有确认项进度和复制副作用。`0087_sop_unified_continuation` 的受限 SQL owner 集中 active 行锁、自然 session expiry 重绑、幂等 open/close、终态及窄 historical issuer。`usage.ts` 共享完整当前选择与 scope 投影，普通入口保留 current gate，continuation snapshot 仅返回绑定单 flow 与 exact dependencies。停用后的旧 handle 永久关闭，经正常 rollback 恢复当前版后显式新开仍走完整 current 校验。正式 v12 资源停用入口由 `0088_sop_resource_lifecycle` 和同一 facade 接入。`contract-view.ts` 集中视图与原 publication 风险格式解析，`sop-command.ts` 将 `QuerySelection` 与 `OpenProof` 在 DTO 边界归一。v12 C 使用原 current entitlement 的完整商品及场景选择，D first-open 固定原 C ready receipt 的 UUID、facts版本与选择摘要。资源停用来自已确认表格行及完整历史 binding inventory，经独立质量目标后在原发布事务内写入永久事件与谱系。 `0091_sop_entry_stop_batch` 按语句读取新增及继承的发布谱系，每个候选版本展开一次材料，沿用原停用判定终结受影响的 active handle。rollback保留事件历史与已关闭句柄的终态。验证入口见[continuation 服务端验证](how-to-verify-sop-continuation.md)。


独立查询使用已冻结的 `cs-ai-c11-openapi-1.25.0-schema-1.30-0fb1dc76ee2b`，由 `sop-query-routes.ts`、`sop-query-operation.ts` 和 `sop-query-database-read-port.ts` 分别拥有 HTTP 校验、查询编排和受限数据库调用。`packages/database/candidates/0084_sop_query/` 在完整 0083 前驱之后生成并安装候选，只允许临时 PG15 测试；不属于默认迁移目录。它从不可变图谱系读取当前发布，维护请求终态与租约，重新校验授权，不另设 current 指针。图片缺少完整预览协议时返回 blocked。

桌面 `main/sop-query-runtime.ts` 拥有独立查询的选择、图推进、失效、短期动作句柄与剪贴板副作用。`shared/sop-query.ts` 定义窄命令、wire 校验与 renderer 投影；SOP 独立 preload 只传动作意图，不提供 URL、token 或任意正文复制。只有显式 loopback `faq-v2` 加 `sopQuery: menokin-sop-query-v1` 的合成 profile 启用此入口。只沿明确边推进，sequence 不补出边；每次选择或复制都重新检查同一内容及原租约。验证与未完成边界见[独立 SOP 查询验证](how-to-verify-sop-query.md)。

统一 taskgraph 桌面由 `main/sop-unified-runtime.ts` 拥有单个历史流程、确认进度、原请求重试、短期动作句柄、过期、媒体工作取消与原生复制。`sop-unified-port.ts` 拥有固定合同路径、wire parser 和完整媒体绑定。Query 的 `ContentIntakeQuery` 拥有当前店铺。v12 分别用旧 FAQ 合同和 SOP v12 合同发现筛选项、保管商品与场景选择并取得资格。FAQ 查询只使用 FAQ 条件，手动查流程与 SOP 候选共用 Main 的 v12 条件，两个入口均只接收所属的稳定词项 ID。仅获 SOP 资格的店铺仍可查流程。`shared/sop-task-graph.ts` 拥有纯图校验及推进，`shared/sop-unified.ts` 拥有窄 IPC 命令与展示投影，`SopUnifiedView` 只显示投影及发送意图。`sop-image-decoder.ts` 在 Main 解码已核对哈希的图片，GIF 使用无 preload、无 Node 的隐藏 sandbox 文档，拥有取消和截止清理。v11 与 v12 合成 profile 必须分别匹配精确受锁合同，正式运行保持未激活。正常后端及原生复制验证见[continuation 验证说明](how-to-verify-sop-continuation.md#桌面正常后端联合验证)。

预览暂存的回滚恢复由 `linked-preview.ts` 拥有：`stagePreviews` 返回绑定本次快照的 `commit/rollback` 句柄；明确回滚跳过已回滚前驱，成功提交只结算本次快照并截断其前驱链，不影响后继暂存。两个解析调用方各持有自己的句柄；普通发布别名采用不结算待定暂存。service 对未知冻结保存原句柄和完整候选键，同一存活实例重试经当前授权及数据库结果确认后才恢复，不借用可变输入槽，也不承诺重启恢复。同候选版本的删除回执只从当前预览集合收缩，末行取消的空态屏障不能被旧回执扩大。完整取消由 owner 按候选版本清理同数组别名并保留版本屏障；迟到解析不能复活已取消版本，迟到旧取消不能清除更新投影。更高版本才可按准确输入对象重建。

W5 的 `@customer-agent/contracts/sop-candidates` 从冻结的 OpenAPI 1.31.0 生成发现和选中的校验器。`sop-candidate-operation.ts` 在当前授权范围内匹配并保存短期候选，选中后复用 v12 的就绪回执。数据库的两个调用入口和临时记录只装入专用合成 PG15。Main 的 `SopCandidateSearch` 随 Query 的提交保管原资格和服务端引用，把显示名称和本地句柄发给 Query 主帧。选中返回 `SOP_STALE` 时，Main 用原发现请求确认整轮是否失效。选中成功后，v12 实例持有首开请求及后续进度。[W5 验证方法](how-to-verify-desktop.md#w5-候选与安装包联验)

### OBS-01 观测机制

`apps/api/src/observability/` 仅做纯转换。`assembleTrace` 校验 ordinary/SOP 阶段顺序、trace 关联、重复和迟到，汇总状态和耗时。`summarizeLatency` 统计 p50/p95/p99、样本与错误数、warm/cold。`buildAlertRecords` 只读已分类的预算、unknown operation、dead-letter、stale release 和 release-index 事实。`aggregateEvaluationPair` 按冻结合同校验 ordinary/SOP，按固定 dataset ID/version 聚合。脱敏先删未知字段，序列化再用合同 parser 重建 canonical 输出。

`apps/desktop/src/main/observability/` 只把 copy、overlay 和 Dashboard 的稳定字段转换成合同 `StageRecord`。它不持有 Query、SOP、release、Dashboard 或授权状态。

API 与 Desktop OBS 直接从 `@customer-agent/unified-contracts` 获取唯一合同类型和 parser，无副本或同步脚本。`scripts/observability/report.ts` 用合成 fixture 重建 JSON 及 Markdown，延迟仅代表样本分布。

INT-API 的 typed observer port 接收 API request ID、QueryCoordinator 的 access、release-read、recall 或 SOP stage 及 response validation。默认序列化 sink 用 OBS runtime canonical serializer。observer 或 sink 失败不改变结果。QRY-01、SOP-01 各管自己的 pipeline。INT-DESKTOP Main 组合 Query/API session adapter、共享 DSH control plane 和 OVL `OverlayController`。DSH release invalidation 经 typed Query command 取消查询、使旧复制句柄失效并清空旧内容，无通用广播。默认 sink、retention、告警接收人和真实 dead-letter 存储待定。

### INT-API unified query composition

`server.ts` starts the runtime from intake pools before listening. Each process has one `integration/query-runtime.ts` assembly with a shared admission/query `AccessEvaluator`, `QueryCoordinator`, `ContentPipeline`, active replaceable `SopPipeline` and OBS port. `integration/access.ts` maps DB presale/campaign/aftersale to ARC domains and expands shopless grants over active scopes. Renderer projections confer no authority.

`integration/release.ts` types content and SOP inputs from the source-gated current `intake_usage` release. Startup, publish and rollback share single-flight activation. Only activation indexes content. Every query reads the release ID once. External change triggers reload and unavailability, never stale results. Shutdown rejects new queries and waits for activation.

`/v1/search` retains its transaction. The event repository claims idempotency before requesting `SearchBackendResult` and owns `query_events`, `candidate_impressions`, source-denial audit and mapping. `SearchResponse` and impressions reference gated `release_items`. Missing current-lineage upserts abort activation with `RELEASE_INDEX_ITEM_GAP`. Assigning response/event identities to normalized intake entries requires an approved contract or migration change.

SOP flows stay outside `SearchResponse` despite the separate `/v1/sop/query` freeze. Return 503 `OVERLOADED` (`OverloadedErrorEnvelope`, `details.reason=SOURCE_GATE_NOT_READY`), with `details.sop_reason` set to `SOP_UNAVAILABLE`, `SOP_SEVERITY_ORDER_REQUIRED`, `SOP_GATE_B_UNRESOLVED` or `SOP_FLOW_CONTRACT_UNAVAILABLE`. Roll back events and impressions. Never substitute content. Verify Main parsing of search and all four errors with Electron and synthetic HTTP/PG. Default API OBS logs only stable request/query tokens, failure codes, redacted query fingerprint and stage timings.

`startApi` uses one environment snapshot. Before pool construction the private bootstrap parser validates mode, product identity, object storage, database targets and distinct purpose logins for all three intake pools. `CUSTOMER_AGENT_QUERY_MODE` defaults to `unified`. Explicit `intake-compat` uses intake FAQ and independent SOP APIs. It returns 503 `OVERLOADED` on `/v1/search` after admission and validation but before receipt replay. Each `/ready` reports mode and `x-customer-agent-query-mode` and rechecks the current catalog against entitlement gates for whole-release provenance, source, family and approval. Request transactions own eligibility, SOP facts, media and query `ready`/`blocked`.

Restore evidence v2 fingerprints resolved mode, logins, DB targets and pool limits without secrets. `release-query-profile.mjs` uses candidate stack/API parsers. The probe shares the `/ready` release reader. Deployment checks config before migration and pointer switch, then verifies the mode header after restart. Verify rollback for every committed migration prefix.

### 精确修复后继的版本接收（2026-10-12）

治理 `export_customer_agent_repair_successor.mjs` 拥有批准记录、六件不可变冻结字节及 v6 八件导出包；累计 schema 只作参考，实际安装消费 upgrade。产品 `customer-agent-contract-set.mjs` 验证同一 Git 来源的批准/全部成员、39段前序及独立 `repair-contract-set.lock.json`，原主锁不变。合同生成器选择已验证 repair 快照；数据库生成器先重建并逐件比较原39段，再追加0040。runner 在0040事务内做前后物理校验及回执记账，COMMIT_UNKNOWN保留待恢复语义。治理来源提交379b793已正式导出，产品已接收独立repair锁与0040，生成合同的内容、ID、来源SHA及摘要统一取同一后继快照。接收状态VERIFIED_NOT_ACTIVATED；正式 HTTP/Main 和持久图片生产装配仍未开放。
