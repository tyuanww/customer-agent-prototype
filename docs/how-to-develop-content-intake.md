# 如何验证合成资料导入

仅用合成数据，禁读真实工作簿、员工资料及飞书凭据。P1 不启桌面、API 或数据库。P2 实库测试用临时 Unix socket PG，退出清理。已打通原生选文件、确认参与人、校验、存报告、确认直发和坐席查询。接收 OpenAPI 1.22.0/schema.v1.25 时有 35 段迁移。新候选走 direct-v1。实机人工验收与正式接入见 [TODOS](../TODOS.md)。

## 运行

沿项目要求使用 Node 24.x、pnpm 11.19.0，依赖缺失时执行 `pnpm install --frozen-lockfile`。

```sh
pnpm test:content-intake:p1
pnpm content:intake:probe
```

首条验 API 实验权限、审批及共享解析格式、限制与子进程生命周期。第二条写 `.gstack/content-intake-p1/` 的 `valid.xlsx`、`missing-c3.xlsx`、`issues.xlsx`、`probe.json`，回读核对坐标和摘要。可用 `pnpm --filter @customer-agent/content-intake probe /absolute/owned/output` 指定专用目录，同名文件会覆盖。

样例含来源页、`faq-p1.1`、非活动域、稳定 ID、启停和空相似问法页。两条合成稿保留 C2 中文换行。仅清 C3 时报单个 `FAQ!C3 REQUIRED`。报告正文用纯字符串，禁公式。

ZIP 逐项限展开量，局部与中央文件名须一致。内部部件限规范 ASCII，中文表名及内容不限。拒绝 Unicode 路径别名、点路径、重复行或单元格、超界列定义及所选页背景图、绘图引用和图片，防 ExcelJS 漏读。仅验证统一模板，第三方 ZIP 命名另验。

## 所有者与复用

- `packages/content-intake`：ExcelJS 4.4.0（MIT）、yauzl 3.4.0（MIT）、saxes 6.0.0（ISC），模板、错误坐标、前置预算、报告实物和子进程生命周期。不做通用映射或客户原表兼容。
- `apps/api/experiments/content-intake-p1`：权限交集、委派、候选材料、风险、人工证据及提交点。复用 test-support JCS/SHA，不进 API dist，不注册 HTTP，不加数据库权限。
- P2 `apps/api/src/content-intake` 复用正式 validator、对象存储与该解析包，隔离实库执行器、合成 HTTP 和桌面 Main/preload/界面已消费；正常服务的 intake 注册条件见[运行接入](#运行接入准备与并行边界)。

`apps/api/experiments/intake-runtime/runtime-candidate.ts` 仅供本机显式合成测试，不读 `.env`，不开生产入口。复验用[23 项 PG15 证据](../evidence/qa/intake-runtime-closeout/README.md)中的门控命令，正式环境禁用合成 provider 及账号。Menokin 映射与四域模板见[整理说明](reference-intake-menokin-readiness.md)。

## CSV 与 XLSX 输入

CSV 自 OpenAPI 1.22.0 / schema.v1.24 冻结接收，v1.25 仅追加旧 CHECK 执行权限，格式与 HTTP 合同不变。API 通过同一隔离 runner 调用 `packages/content-intake/src/csv.ts` 和 XLSX 解析器。`src/faq-rules.ts` 共管 FAQ 与问法规则。CSV 适配器用固定运行依赖 `csv-parse` 7.0.3（MIT），严验编码、引号、列、来源及预算。原件摘要取原 Buffer，含 BOM 和换行。解析通过不代表确认来源、授权或可发布。

CSV 单文件 23 列，问法独立编号，同稿重复字段不一致则整批拒绝。格式依来源登记的模板、规则、映射和结构摘要，不看文件名。CSV 用 `faq-csv-v1` / `intake-csv-v1` / `faq-csv-columns-v1`，XLSX 沿旧规则。原表仅整理一次，不增永久映射，旧表不能直接上传。`experiments/csv/` 只留合成原字节，解析仅在 src。Mac 开发态上传、XLSX 错误报告、修订、确认发布及另一客服查询复制见[CSV 接入证据](../evidence/qa/intake-csv-runtime/README.md)。生产和真实资料另验。

## P2 权限与持久候选事务

```sh
CUSTOMER_AGENT_PG15_BIN=/absolute/path/to/postgresql15/bin pnpm --filter @customer-agent/api test:intake:transactions
```

合成主体、来源和生成的 XLSX 验权限交集、批量授权、撤权保留下游、原键恢复、候选冻结/修订/取消和错误报告回读。安装账号限临时集群，禁配 API 启动。此测试不授正式角色 `content_intake` 权限。

服务仅收已验会话与 objectId，拒绝路径、远程 URL、客户端 rows/digest 和 renderer 身份。测试登记根 allocation、身份事实、来源/词项及接收对象。上传用隔离 HTTP，正式组织事实和运行装配另验。回执用 `backend_review.receipts` 的 `intake:` 空间，以 SHA-256 永久绑定请求，不依赖 24h HTTP 缓存或有期限的 HMAC 密钥。重启以原 jobId 恢复解析或取原候选。提交未知先查原任务或操作，不换键。

商品/场景稳定 ID 用英文逗号分隔，只认同品牌/域下通用或当前店的登记词项。正文、问法分版，缺行继承。来源版本待独立确认时记 unknown，不看文件时间。K 列 `对应通用条目` 精确填 `sourceId/businessEntryId`，空值解除，缺行继承。解析须传 `scopeKind`，禁用店铺 ID `brand` 推断。0028 在发布或回退事务内核通用根、范围、适用交集和品牌不可覆盖。坐席先按资格和选择过滤，再算店铺覆盖与通用回落，最后分页。多选未全覆盖保留通用稿，不按相似标题合并。[同题覆盖验收](../evidence/qa/content-intake-p2-family/README.md)不含发布、使用资格和产品接线。封闭原子发布与旧写隔离见下文。生产角色注册和真实数据未开放。

写回执后、COMMIT 前，事务用数据库时钟复核业务授权、分配母资格和相关主体事实截止。新负责人撤权或接管仅验当前资格，发新授权须覆盖全期限。base 检查取发布 advisory lock 保护无 current 行的首次导入。旧写影响集合另过 0022 共存门。

已验 actor/source 并发准入、0029 四类对象字节预留、引用保护、明确失败释放及 10→100 并发准入和合成发布历史。取消任务不准删除历史对象。保留期和受控回收待批。见[容量核对与历史保留](#容量核对与历史保留第二组)。

## P2 设置内的权限配置

FAQ 合成入口的侧栏「设置」含「权限」「账号」，无 `dashboardPermissions` 则隐藏。总监、经理按 `mayAllocate` 配置，主管、组长不能配置他人。见[岗位、账号命令及 43101 登录边界](reference-intake-pages.md)和[操作步骤](how-to-operate-intake-pages.md)。选现有范围和目录具名人员，岗位限「客服」「客服主管」，动作固定，不单选 `rollback`、`candidate-cancel` 或 `review`。填有效起止和原因，先「预览权限」再「确认保存权限」。预览标明未保存，「返回修改」不写授权。撤销先核记录并填原因。缺当前姓名可按编号、范围、时间和原原因核撤，不猜姓名或要求手填员工 ID。无 delegation、接管或根 allocation 编辑。

| 所有者 | 接线与不变量 |
| --- | --- |
| API authority / discovery / service | 复用冻结 `GET /v1/intake/grants`、`POST /v1/intake/grants/preview`、`POST /v1/intake/grants`、`PATCH /v1/intake/grants/{grantId}`。目录用 `purpose=grant-recipient`，范围取 authorization。预览只读，保存重验。SQL 扫描前限可管理范围，再验资格。游标不含范围外授权 ID |
| `grants-http.ts` / management HTTP | 复用 management 唯一强制产品会话 service 和授权实现。[注册条件](#运行接入准备与并行边界) |
| Main `ContentIntakePermissions` / 权限 IPC | 持主体和来源 ID、短期句柄、会话代际、人员与资格最早截止、固定预览及写请求。到期清理，取消后拒迟到结果，未知只恢复原请求。核 sender、main-frame、会话 |
| Dashboard preload / `IntakePermissions` | 仅开放 `dashboardPermissions.current/command/onInvalidated`（`dashboard:permissions-current`、`dashboard:permissions-command`、`dashboard:permissions-invalidated`）；renderer 提交选择与确认意图，没有通用 HTTP、员工 ID 输入或凭据 |

[权限配置增量](../evidence/qa/intake-grant-management/README.md)通过 HTTP、受限用途池、PG15 共 3 项及桌面单元/组件 80 项。[集成 Electron 验收](../evidence/qa/intake-parallel-recovery/three-part-completion/README.md)用 `purpose-runtime` 合成宿主，具名总监预览取消无效、保存后具名坐席获新查询资格、撤销后重取拒绝。980×680 深浅色均可操作，无横向溢出。在 `apps/desktop` 运行：

```sh
CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E=1 ./node_modules/.bin/playwright test tests/e2e/content-intake-permissions-real-stack.spec.ts
```

未单验经理、真实员工名单、生产账号或正式装配。版本和角色上限不变。

## P2 来源确认与历史审批兼容

`confirmSource` 验精确键、文件摘要、获取方式、确认权限和证据版本 CAS。同源整数不得落后发布或同号换文件，opaque 须有权人核对。理由和结果写永久私有回执，材料摘要不变。

`createContentIntakeService` 仅留旧 adapter 参数兼容调用，不调用、不启用审批写。新接收和显式修订走 direct-v1。发布与回退不建审批包、实例、人工任务或审批事实。四个候选/回退审批写接口拒绝旧请求并返 `409 MODE_CONFLICT`。历史 GET 无外部 I/O。

保留 approval-v1 候选、不可变谱系、审批证据及回执。未发布旧稿仅可显式修订或重导转 direct-v1。历史审批过期或撤销仍限继承、查询与回退，直发不能复活。测试用历史 fixture 建旧资料，生产无绕过开关。[原审批验收](../evidence/qa/content-intake-p2-evidence/README.md) · [当前直发验收](../evidence/qa/intake-direct-publication/README.md)

`ready` 不是发布回执。最终写入始终在锁内重新验证来源、质量、权限、事实、会话、范围和基线；不能信任早先 GET 或幂等回执中的 readiness。

## P1 测量含义与未验证范围

500、5000 行（10 倍）各跑 10 次。样例含六页、排除页合并单元格及八个图片引用。报进程总延迟 p95/p99、子进程 maxRSS、Node 调用方事件循环 p99、取消至退出耗时及网络尝试数。两项尾值均为样本最大值，不能推算 SLA 或真实容量。

`src/policy.ts` 统一预算。预检文件字节、ZIP 数量/重复路径/实际展开量、宏/外部关系/XML、坐标/共享字符串/单值和媒体。所选页不支持媒体则阻断。未选页仍验资源安全，不入结果。子进程只收有界字节和固定 context，隔离会话环境。取消或超时须退出后再接任务。

选中页实际读取文本限 300 万 UTF-16 单元（`normalizedTextChars`），共享字符串逐次计。序列化前拒绝放大输入，预留 JSON 转义、重复行字段和元数据空间。单格、行数、ZIP 和输出限额同时生效，不能相乘推算容量。

P1 未验 CSV 入口、SOP 图和媒体、商品/场景词项存在性、正式稳定版本分配、来源先后、持久候选/幂等/PG 竞态、真实飞书审批/附件和多客户端、Electron utilityProcess 打包、Windows/Linux/真实 Main 延迟及 OS 内存和出站限制。零网络尝试不能证明系统断网。`--max-old-space-size` 不限全部 RSS/Buffer。P1 不查库，10 倍存量 PG 查询计划另验。

新增生产依赖与既有项分别审计。ExcelJS 仅用 uuid.v4，锁 CommonJS 兼容版 uuid 11.1.1。minimatch 的 brace-expansion 按兼容 major 锁修复版。沿用 Vitest 3.2.7，未启 UI/browser 服务，既有公告另处置。

P2 已覆盖的词项、版本、候选与 PG 场景见[事务验收](../evidence/qa/content-intake-p2-transactions/README.md)，不沿用 P1 的零数据库查询结论。

实际运行结果链接由[执行计划 §0](plans/2026-10-03-content-intake-requirements.md)维护。

## P2 旧发布入口共存门

0022 让旧 SQL 发布和回退先取 `backend_review.lock_content()` 再走原锁和门禁。按整个绑定域的登记来源判断。触及 active 或新谱系拒绝，旧全量回退无 P2 审批计划也拒绝冲突。异域发布同事务继承新目录、统一空 SOP/media 及原审批谱系。

旧 API 冲突返 409。0022 不开放新 schema 应用权限、生产 mode 或候选发布。来源 mode 和目录均为隔离 fixture，不放行真实 active。合成管理和恢复见下文。

```sh
CUSTOMER_AGENT_PG15_BIN=/absolute/path/to/postgresql15/bin pnpm --filter @customer-agent/database test:integration
CUSTOMER_AGENT_PG15_BIN=/absolute/path/to/postgresql15/bin CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/content-release.integration.test.ts
```

API 实库先按 `test:intake:transactions` 构建 contracts/database/content-intake runtime。数据库验从 21 段追加、拒定义漂移及 ACL。API 验消费者和双会话锁序。逐条继承、审批撤销传播仍用该事务命令。见[旧写共存验收](../evidence/qa/content-intake-p2-legacy-fence/README.md)。

旧 owner 上传入队前改来源指纹，0022 保护 `advance_source_snapshots` 和 `restore_source_snapshots`，修正 actor admission 及组织审核 worker 首锁。旧 snapshot reservation 须取消并恢复才能转 active，仍需正式启用 API 批准、base CAS 和使用资格。

上传和批量取消的 SQL 先锁内容再锁 actor admission。API 不取次锁。`content-import.integration.test.ts` 验阻塞时 PG 锁集合和取消后再上传。

## P2 候选质量预览与 SQL 消费探针

`test:intake:transactions` 验内部只读 `qualityPreview(actor,key)`。每次按 `review` 重验资格、完整键、来源、base 和候选状态，读冻结材料，不缓存权限或写回执。普通稿用 `qualityTargets`，数据库算 population 摘要和 `sha256-ranked-v1` 样本，关键稿必审全部启用项。稳定 ID 取来源和业务 ID。候选摘要另绑问法、词项、说明与显式停用，补旧 population 对停用的遗漏。

`synthetic-quality-preview` 仅预览，不能当作冻结计划或通过证据，不能签发布票。`population[].content_hash` 是抽样摘要，禁写要求 governance hash 的旧 staging。`has_conflict=false` 仅分组，发布须另核跨来源冲突。

实库测试建合成旧批次和 worker lease，将预览原样交 `freeze_content_quality_review_plan`，回读目标数、population/selection hash。`record_content_quality_review_evidence` 验缺扩样、伪通过、关键稿漏审均拒绝及合法结论落盘。产品不建旧批次或伪造 owner/dual-review。

旧 `OwnerAcceptanceRecord` 限 `g1a_offline_only`。原生人工审批不可转换。实库验证审批和质量通过仍拒未登记 owner 承接。见[合同交接](reference-content-intake-p2-contract-handoff.md#候选到发布底座的映射差集)。

### P2 冻结质量计划与逐条检查

合成 PG 用 `freezeQuality(actor,{operationId,key})` 冻结，`quality(actor,key)` 读计划，按 `initialScriptIds` 原样提交 `checkQuality(actor,{operationId,key,phase:'initial',checks})`。逐项交 `{scriptId,contentHash,defect,reason}`，缺陷须填原因，拒汇总或自定结论。常规可自检，关键稿须未参与材料的有权人员。

每轮原子提交全集。`expansion_required` 按 `expandedScriptIds` 交 expanded，原初样内容和结果不得变。缺陷须整批修订。`passed` 仅过质量门，仍验来源、权限、事实、负责人和发布门。未知 COMMIT 用原 operation 取历史回执，重读资格及状态后才能发布。

`0023_intake_quality` 两张私表只追加，生产应用角色禁用。逐条结果决定状态，无可写 passed 指针。保留 wire、旧质量函数和旧迁移。实库覆盖 `content-intake.integration.test.ts` 和 `postgres.integration.test.ts`，沿用上文合成命令。


## P2 原生候选原子发布

`test:intake:transactions` 从 XLSX 经来源确认、质检、确认直发到谱系回读。仅接续测试执行器显式建立的原生基线。服务不建基线或自动迁移旧同域数据。0028 在提交点验同题覆盖及完整目录。

来源及质检通过后调 `publish(actor,{operationId,key,baseReleaseId,sourceEvidenceVersion,confirmed:true,title,summary})`，拒绝旧 approvalEvidenceVersion 或缺确认。发布单独授权，无需 content-manage/review。私有 SQL 持内容和发布锁重验，按库钟记录确认、消费最长 60 秒票据，候选从等证据经 ready 到 publishing。目录、公告、唯一 current、永久关联和回执同事务，COMMIT 前复验截止。direct-v1 不建 reviewRequest 或审批事实。混合谱系仍验旧审批和继承 owner 期限。

`COMMIT_UNKNOWN` 用原 operationId 调 `operationReceipt(actor,operationId,'publish')` 或原样重试 direct-v1。已提交不重复远程观察或发布。拒绝同键换载荷或换键重发同一候选。回执不授权。隔离管理 HTTP `GET /v1/intake/operations/{operationId}?action=publish` 按当前主体和动作隔离，取消用 `action=cancel`。

旧审批格式的未知发布/回退只读原回执，不改写为 confirmed=true 或换键重试。

不可变材料保留新字段。release_lineage 绑定完整候选及来源内条目。缺行继承，停用保留版本。跨源跨域完整复制旧成员，按 publicationPolicy 重验来源、owner 和历史审批。内部说明限管理审核。未支持媒体和非空附件说明仍阻断。坐席只读白名单见下文，正式接入另批。映射及限制见上文合同交接。


## P2 纠正回退与同题覆盖验证

FAQ 工作台列当前和前一发布，读影响后 Main 弹窗确认，默认取消。回退新建版本、公告和永久回执，不恢复旧指针。direct-v1 不建或复用审批证据。范围不全须完整纠正稿，目标内容或审批失效拒绝。未知结果恢复原操作，禁止换号。见[旧审批回退](../evidence/qa/content-intake-p2-rollback/README.md)和[直发与回退整链](../evidence/qa/intake-direct-publication/README.md)。

```sh
pnpm test:intake:desktop
node scripts/probe-intake-family-sql.mjs --output .gstack/family-sql-check.json
```

Node 24、Electron、PG15 运行首条构建及上传回退联调。第二条用临时 PG15 验家族守卫和 `usage-sql.ts`，独立枚举条件、覆盖、最早截止，含空页、未来生效及被覆盖稿。JSON 会覆盖，限自有路径。局部性能不代表十倍候选、审批、回执与对象历史。[同题覆盖证据](../evidence/qa/content-intake-p2-family/README.md)含全量 PG 超时和修后局部复测，未全量通过。

## P2 桌面 Query 合成入口

`pnpm dev` 设 `CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE=faq-v2`，`CUSTOMER_AGENT_DESKTOP_API_ORIGIN` 和 `CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN` 用 `http://127.0.0.1:<port>`，身份端口为 API 加一，避开生产端口。缺 flag 走旧入口，错配拒启。打包在 `synthetic-stack.json` 的 `synthetic-local` 设 `"contentIntake":"faq-v2"`。标准栈缺路由，须隔离合成宿主、已登记来源权限与发布物、获批会话。

正常 API 在产品认证及 `intakeDependencies` 齐备时注册 `apps/api/src/content-intake/usage-http.ts`，隔离合成宿主也复用此插件。见[运行接入](#运行接入准备与并行边界)。Query 在 `/v1/intake` 下使用 GET `/authorization`、`/sources`、`/sources/{sourceId}/vocabulary`、`/shop-directory`、`/snapshot`，POST `/entitlements`。复用认证原 actor 和私有会话。拒绝额外身份、选择字段及重复查询参数，统一 `IntakeError` 和 `no-store`。

### P2 授权店铺与来源发现

`authorizations`、`sources` 每页持内容和会话锁，重验组织事实、业务权限与分配资格。`actions`、`mayAllocate`、`mayDelegate` 独立。重叠取保守截止，无权返空。签名游标绑定会话、列表类型、完整投影和最早截止。列表变化或重启报 `PERMISSION_CHANGED`，重读首页。每页 100，有权来源超 5000 报 `FILE_LIMIT`。0026 按来源索引未撤授权，按动作、种类聚合。发现不缓存授权、不写回执、不续期。

Main `loadIntakeAccess` 复核两表后投影 `{validUntil,shops,sources,capabilities}` 限时选店。跨 HTTP 非原子，签发重验。每表 50 页，三次共 8 MiB，可少于 5000 项。超限、取消、换会话、重页、越界或撤权拒整份。品牌通用和无 query 不可选。0033 名称仅展示，失败留授权 ID。

`ContentIntakeQuery` 读齐冻结词项，验店、品牌及域，限 5000 项、8 MiB。改名、撤权或分页变化重读。「筛选」可多选、清空商品和场景，空维度仍受店及来源授权。Main 验菜单 ID 后调用 `ContentIntakeUsage.select/refresh`。换店清条件，切条件撤结果及复制，留问题手动查。

### P2 使用资格与按店目录

`issueEntitlement(actor,request)` 按 OpenAPI 1.17.0 验 `shopId/contextGeneration/productIds/scenarioIds/releaseId`，0025 原子绑定会话及选择。换店、条件或重登须重签。仅签 current，可用 releaseId 作 CAS。`snapshot(actor,{entitlementId,cursor?,limit?})` 每页锁内复核，不收会话和选择。普通发布后旧资格仍读原 release。新版含空目录均收齐后整份替换。

每页 1–100 条，默认 50，去重词项上限 100，必要时提前分页。单条超限冻结或发布前报 `FILE_LIMIT`，须拆条件或显式停用旧条目。Main 逐页用 32 MiB 总余额，可超 `ProductHttp` 默认 1 MiB。不截断或自动重试，仅记 HTTP 状态、已知错误或 errno、耗时。

`SCOPE_DENIED` 或 `PERMISSION_CHANGED` 核对登录与范围。`ORG_FACTS_UNAVAILABLE` 刷新组织事实。`APPROVAL_UNAVAILABLE` 或 `APPROVAL_REVOKED` 停用并核对历史 approval-v1。`LEASE_EXPIRED` 重签，`BASE_CHANGED` 重取 current，`MODE_CONFLICT` 核对不支持的目录模式。

### 检索与复制复核

每次重取完整资格快照。FAQ 用 retrieval-core BM25，标题及启用问法权重 3、正文 1，k1=1.2、b=0.75，同分按快照顺序。超 5000 条或 2 MiB 字段报 `LIMIT`。计算后让出事件循环，重验原资格再投影。见[选款、弃权及装配](reference-project-architecture.md#桌面查询与工作台装配)和[独立 SOP](how-to-verify-sop-continuation.md#桌面正常后端联合验证)。

Main 仅收当前展示 key，按原资格及游标重读目标页。API 验授权、父链、发布依赖、页词项和数据库截止。Main 验来源、编号、版本、完整条目、会话、选择及展示句柄才写原文，保留换行。缺失、不符、双钟超限或倒退均拒写。断网或超 5 秒拒写并提示重试。复核到写入有网络调度间隔，已复制不可撤回。

`cancel` 停查询及在途复制。新发现、换会话或销毁取消发现。迟到响应不能复制或撤销新上下文。到期清结果，自然到期或 `FORBIDDEN/LEASE_EXPIRED` 仅废当前资格。会话、权限或历史审批失效清所有句柄。断网或失败不续期，快照最多保留至原截止。`facts-expired` 提示稍后重试。窗口只认当前查询通知，关联标识不授权。

### 验收与证据范围

原生 Query 使用冻结合同替身、相邻回环端口及临时 userData，结束清理。与管理联调一起运行。

```sh
pnpm --filter @customer-agent/desktop build
pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/content-intake-real-stack.spec.ts tests/e2e/content-intake-query.spec.ts
```

实库探针用临时 Unix socket PG、`ProductHttp` 和 `ProductSession`。替换显示名读取，不读用户 profile，凭据仅驻隔离进程内存。Windows 用 WSL 验后端。远端用已审 SHA、无特权独立目录并遮蔽生产路径。见[远端测试](how-to-remote-development-and-deployment.md)。

```sh
CUSTOMER_AGENT_PG15_BIN=<PG15 bin> pnpm --filter @customer-agent/api test:intake:transactions
```

PG → HTTP → Main 历史探针覆盖撤权与空目录替换。见[资格验收](../evidence/qa/content-intake-p2-usage-context/README.md)与[发现验收](../evidence/qa/content-intake-p2-discovery/README.md)。整链见[独立合成联调](#p2-独立-apipg-与桌面合成联调)及[正式用途合同联调](#正式用途合同贯穿合成-http-与本机-electron)。

合成验证覆盖筛选及上传。菜单、托盘、Dock 按资料管理权限开放审核。[杭州 Windows 证据](../evidence/qa/content-intake-p2-hangzhou/README.md)限记录版本，回退、同题覆盖及其余设备另验。真实飞书、数据、环境 ACL 和 activation 另批。

## P2 管理候选与人工质量检查

FAQ 合成工作台按来源权限展示候选、材料、差异及冻结抽样。检查每页 20 条，未保存禁翻页或提交。换候选须放弃草稿。判断与表单互斥。提交后重读状态，回执只反映历史。关闭提示未交判断、处理中及未知结果。退出或强关丢失内存恢复信息，服务端操作继续。

命令见[验收与证据范围](#验收与证据范围)。

来源确认、人工质检、原生确认直发由 Main 冻结摘要、基线、来源证据版本、confirmed 和操作编号。renderer 交意图和表单。取消不发请求，确认重验会话、权限和取消代次。丢响应后来源重放原 POST，direct-v1 查回执或原样重试，历史审批只查回执。发布后读取失败保留已确认状态。

常规自检、关键稿独立判断保留。质检通过仍须发布授权。

新上传读最小管理上下文（OpenAPI 1.19.0 / schema.v1.21）和 1.16 参与人目录。

### P2 已确认参与人目录

`GET /v1/intake/principals?sourceId=source-a&purpose=contributor&limit=50` 按用途验来源 import 或 grant-recipient 分配资格。返回同租户应用的登记 ID、合成标签和事实版本、期限、状态。禁从账号或姓名推定主体。首次授权不要求已有 grant。贡献人禁用或过期仍可声明，不授予权限。

ASCII 排序，每页扫描 limit 项加一项判断续页。空页也读到 nextCursor=null。会话、来源、用途、limit、权限或截止变化重读第一页。上限 262,144 字节，标签无效整页失败，不截断或改用账号。授权写重验 factsVersion CAS。

`test:intake:transactions` 覆盖实库。目录单测用 `CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/content-intake.integration.test.ts -t 'principals:'`。桥接器通过 Desktop ProductHttp/ProductSession 验分页、取消及注销迟到响应，普通 test 跳过。API 改后先 `pnpm build:services`，再做类型检查或启动宿主。

原生上传使用[已确认参与人目录](../evidence/qa/content-intake-p2-principals/README.md)及下述上下文。


## P2 管理上下文与新接收输入

`GET /v1/intake/sources/{sourceId}/management-context` 验产品会话和来源 import 权限，返回 `sourceId/sourceVersion/baseReleaseId/principalId/factsVersion/validUntil`。无发布才用 null 基线。principal 来自组织认证，禁用登录 userId 代替。未知、越界、未授权来源不可见。不收 query、body、HEAD，不建回执、候选、租约或 ACK。

内容事务持发布锁读来源及基线，结束前复核会话、事实及 import 截止。receive 重验权限和 CAS。`BASE_CHANGED` 或 `SOURCE_MISMATCH` 要重读并请用户核对，禁用 null 或新编号静默重试。合成宿主限 128 字符 ID。

Main 经 ProductSession/ProductHttp 读上下文、提交合成对象、等解析、读候选并验取消和注销迟到响应。原生上传复用该输入。PG15 跑 `test:intake:transactions` 或 `CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/content-intake.integration.test.ts -t 'management context:'`。见[管理上下文验收](../evidence/qa/content-intake-p2-management-context/README.md)。

## P2 独立 API/PG 与桌面合成联调

Node 24、锁定 pnpm、PG15、Electron。Mac 验桌面，WSL 只验后端。宿主用临时 PG、冻结迁移、两个随机 loopback 端口、身份及资料 HTTP 和三条合成多行 FAQ。不读旧库及 `api.env`、`content.env`、`feishu.env`。test-support 建来源、身份和空发布基线，不改生产注册或应用 ACL。

```sh
pnpm build
pnpm dev:intake:synthetic
```

宿主前台运行并预上传、接收、解析候选。另开终端按 READY 启桌面，端口及 userData 独立。

1. 用初始 enabler（固定 ID、岗位 lead）登录。菜单进入资料管理，选候选、查材料、确认来源版本。
2. 查初检、冻结抽样，逐条保存判断并提交。有问题先整批修订。
3. 刷新状态，填标题摘要后发布。弹窗默认取消，确认即 direct-v1，无终端审批。
4. 输入 `identity agent` 后重新登录，选 shop-a，查「洁面」并核对多行原文及复制。换身份仅影响下次登录。

`status` 查状态。`quit`、EOF、退出信号或约 5 分钟事实到期即停，仅清自建 PG 和对象目录。退出 Electron 后按输出路径清专属 userData。禁延长 TTL。远端另备环境。

```sh
pnpm test:intake:synthetic
pnpm test:intake:desktop
```

前者验 HTTP/PG 产物及 CLI 子进程启动、固定命令、EOF 和清理。后者在 Mac 图形桌面从空候选经 renderer/preload/Main 上传坏 XLSX，验 HTTP/PG 失败报告落盘和 ExcelJS 回读，整批重传、检查、确认直发、换坐席查询及复制。仅文件框路径与确认/取消受控，截图在忽略目录 `.gstack/intake-synthetic/`。真实组织、上线、安装包、Windows 合成器及 Mac 人工体验另验。

### 核验产品 FAQ 的 AI 改稿与初审

运行 `pnpm dev:intake:synthetic --faq-ai`。该开发入口为本次会话创建独立的 PostgreSQL 15 和合成产品 FAQ。READY 输出给出本机地址、初始候选键和 `faqAiRunnerCredentialFile`。通过合成登录取得 ProductSession。仅在向此宿主提交 AI 命令时，从该文件读取凭据并放入 `X-Faq-Ai-Runner` 请求头。回执中的操作者来自登录会话，AI 身份及模型来自服务端登记。以下路径均相对于 READY 中的 API 地址。

1. 从原上传接口 `POST /v1/intake/sources/source-a/objects` 提交修订后的合成工作簿。保留返回的对象 ID 与 SHA-256。
2. 向 `POST /dev/intake/faq-ai/edits` 提交 `runId`、完整 `priorKey`、`sourceId`、`sourceVersion`、`baseReleaseId`、`objectId` 和 `objectSha256`。保留回执中的 `jobId`。解析进行中可用原请求重取回执。解析失败且回执带有 `reportObjectId` 时，用同一会话从 `GET /v1/intake/parse-jobs/{jobId}/report` 读取问题报告。解析成功后，使用新候选键办理来源确认并冻结质量样本。
3. 按服务端冻结顺序读完本阶段所有样本。向 `POST /dev/intake/faq-ai/reviews` 提交本次审核的 `runId`、完整 `key`、`phase`、`selectionManifestHash` 和逐条 `checks`。出现 `expansion_required` 时，从下一步的 AI 证据读回初审判断。按 `scriptId` 和 `contentHash` 合入扩样清单，保留原判断及缺陷原因，再提交完整扩样结果。有缺陷时按回执状态改稿。关键稿仍走独立人工审核。
4. 用有审核权限的会话读取 `GET /dev/intake/faq-ai/evidence/{candidateId}/{version}?digest=…`。核对 `edit` 中的原版本和对象、`review.rounds` 中每条结论，以及单列的 `humanQualityState`。响应丢失时用原运行标识和原请求重试。终端输入 `status` 可检查发布记录，输入 `quit` 清理本次合成宿主和凭据。

运行 `pnpm test:intake:faq-ai` 可复核改稿与审核回执、解析失败恢复、独立人工审核和跨页扩样。

用 `pnpm dev:intake:synthetic --faq-ai-publication` 验证发布。使用上面的上传、改稿、来源确认和冻结样本步骤。普通 AI 改稿读取 AI 判断，关键稿由独立人员完成原人工审核。候选显示 `ready` 后，用有发布权限的会话执行既有发布，保存回执并用原操作编号重读。另用坐席会话取得查询资格，核对快照版本和正文。此入口只在临时的合成 PostgreSQL 上安装发布增量，`--faq-ai` 继续验证只记录 AI 证据的流程。

### 核验受管产品 FAQ AI 入口

用 `pnpm contracts:verify --profile=faqAi` 校验产品仓收到的治理原件和锁。合同集 `cs-ai-c11-openapi-1.32.0-schema-1.37-495559444934` 以增量方式安装。按清单顺序在同一迁移事务中应用 `storage.delta.sql` 和 `publication.install.sql`。标准数据库预检仍核对原 92 段迁移账本，并校验增量安装后的结构、函数、触发器及权限。普通 API 启动只回查数据库状态。

受管入口使用 product 会话的 production 配置、飞书身份模式和 `intake-compat`。显式设置 `INTAKE_FAQ_AI_MODE=managed-menokin-product`，并设置 `INTAKE_FAQ_AI_TENANT_ID`、`INTAKE_FAQ_AI_APP_ID` 和 `INTAKE_FAQ_AI_SOURCE_ID` 为获批的单个产品来源。缺少或错配合同、用途权限或来源时，启用的 API 拒绝监听。普通配置默认关闭三条 `/v1/intake/faq-ai` 路径。

每次 AI 改稿和审核均用实际 ProductSession 和受管调用方持有的 `X-Faq-Ai-Runner`。服务端在同一资料事务中核对运行身份登记的范围、可执行动作和期限。数据库只保存凭据摘要。首次来源确认仍由具有权限的账号在原路径提交来源声明，发布仍使用原请求和回执。

运行 `pnpm test:intake:faq-ai` 验证本机正常 API 启动、冻结合同安装、运行身份拒绝边界和两种发布路径。测试使用临时 PostgreSQL 15、合成飞书配置、合成身份和资料，正式反向代理和受管凭据的部署另行验收。

## P2 FAQ 工作台

工作台当前导航与职责见[资料页与设置页](reference-intake-pages.md)。内容库只读取服务端已发布目录；原本机草稿入口及其 IPC 已删除。资料审核和工作台复用同一管理视图，导航切换保留输入，隐藏页仍接收权限失效。

已发布目录支持高级商品/场景筛选。未选维度不增加过滤，不表示绕过店铺或来源授权。目录完整读取后，界面按当前分类与文本搜索显示条数；读取截止不当作话术本身的失效时间。正式模式不请求无范围约束的 legacy 统计或 SOP 管理接口。

界面通过独立窄 IPC 读取 Main 的目录投影，不挂接旧资料适配器，也不共享 Query 的选店、资格与复制句柄。来源所属内容域取登记范围，在原上传选择器中显示；不得以文件名、标题或岗位推断。验证入口见[统一工作台](how-to-verify-desktop.md#faq-统一工作台)。


## P2 FAQ 原生上传

Dashboard 使用既有窄 `dashboard:intake-command` 接口。选择有 import 权限的来源，再选择不超过 10 MiB、符合该来源登记格式的规范 CSV 或统一模板 XLSX。界面必须明确确认整理责任人及所有实际改稿人；本人制作也须显式勾选本人，已确认的历史/禁用参与人可列入贡献声明，其身份事实不授予当前权限。来源、发布基线或当前主体事实变化时，重新展示声明并要求确认。

Main 保留原始字节、服务端对象、parse job 和上传/接收的原操作编号。结果不明时「按原请求重试上传」先重新核对权限，再重放原字节或正文；「刷新上传权限」不会丢弃未知操作。「停止本机等待」只中止本地等待，不撤销服务端解析或候选。没有公开 parse-job cancel 路由。已打开另一个候选时，上传历史不能替换其选择和未提交输入。

来源登记与原件格式不符时返回 `SOURCE_FORMAT_MISMATCH`，核对所选来源及其 CSV/XLSX 模板后重选原件，不自动转换或改写来源。真正的来源版本变化和未登记词项仍是 `SOURCE_MISMATCH`。数据库格式守卫明确回滚时返回相同格式错误；COMMIT 已开始但结果未知时仍按原请求恢复，不能当作格式错误重新发布。

解析进度按用户刷新读取。阻断错误不形成可发布候选；界面展示 totalIssues 和最多 100 条问题，CSV 坐标按逻辑记录计数，多行正文不增加记录号。两种输入的完整报告均为 XLSX，通过认证会话、MIME、8 MiB 字节预算及 30 秒限时下载，由原生保存框原子写入；下载/保存失败不能显示成功。修正全部问题后重新选择整个文件。解析成功接入已有来源确认、质量检查和二次确认发布流程，不因缺行推断删除；从当前候选点击「修订当前候选」，确认后上传完整修订稿；Main 固定旧键和来源，解析失败保留旧版，成功产生同 ID 下一版，来源确认和质量检查必须重新完成；旧 approval-v1 候选显式修订后为 direct-v1。

报告容量实测、有限文件读写、停止/恢复与完整消费的命令见[原生上传验证](how-to-verify-desktop.md#faq-原生上传与报告)。该切片没有新增生产 API 注册、真实飞书 transport 或运行 ACL。手动测试模板须为当前登记来源的合成资料；不得选择客户工作簿或员工文件。

用户最终从飞书表格导出 CSV；当前接线已支持规范 CSV 原件，不在客户端转换为 XLSX。实际原表仍需按已确认字段整理，首批来源及固定字段差异见[当前计划 §0.53](plans/2026-10-03-content-intake-requirements.md#053-角色上限与直发候选2026-10-08)。未把原表正文送入合成运行链，也未认领旧目录。

### 候选修订与取消

「修订当前候选」和「取消当前候选」只接受无参数意图。候选键、摘要和原操作编号由 Main 保存，API 在实际操作时重新验权与检查版本。处于发布中、已发布、已取消或已失效的候选不能修订/取消。取消成功使该候选版本不能发布，不会下架已发布内容。

取消结果不明时查询原回执或重试原请求，不能换编号重新提交，也不能凭网络错误宣称已取消。上传接收结果不明时同样保留完整旧键与原载荷。撤权会隐藏修订资料；尚未提交、也没有解析中的本地准备仍可明确清除，权限投影过期或断网不会阻止这一纯本地操作；随后重新选择有权候选仍须新鲜权限。解析进行中须先核对其终态，没有伪造的服务端解析取消入口。

## 运行接入准备与并行边界

同题家族和直发已合成验证。真实组织、账号 ACL、认领和 `v2-active` 须绑定获批环境。见[实施计划 §0.53](plans/2026-10-03-content-intake-requirements.md#053-角色上限与直发候选2026-10-08)和[第三组交接](reference-content-intake-p2-contract-handoff.md#7-第三组运行接入交接2026-10-08候选未激活)。

- **正常服务装配。** `intakeRoutes` 按产品会话和私有配置装配同库异账号三池及对象库。`createApiApp` 凭 `intakeDependencies` 和产品认证注册 usage、SOP continuation 及管理。管理插件验会话，使用认证、business/worker 池、对象库和标签。生产要求来源声明。失败或关闭时清池。API 不迁移，`intake-compat` 在 `/ready` 验当前整版目录。配置责任人、组织依赖及后验须明确。环境、配置、ACL、基线不符禁启。禁用合成管理员池、固定身份和测试标签作为正式输入。见[入口](../apps/api/src/server.ts)、[装配](../apps/api/src/app.ts)、[管理 HTTP](../apps/api/src/content-intake/management-http.ts)和[启动配置](reference-api-runtime-config.md)。
- **用途权限。** 0021 隔离旧应用角色，0033 接收 1.23 用途能力。验证组织、业务、worker、usage 各表及函数的允许操作与越权拒绝。超权、缺权均拒绝，不得仅授 schema USAGE、沿用管理员权限或改旧迁移补齐。`runtime-pool.ts` 借连接时切 NOLOGIN 角色并验 `assert_purpose`。事务锁会话，业务写永久回执。失败收尾借 worker `terminalPool`，COMMIT 未知不回滚、不释占用。见[P2 基础迁移](../packages/database/migrations/0021_content_intake_v1_20.sql)。
- **组织输入。** 身份 provider 登录，事务用 `principals/principal_facts/role_rules` 验精确部门 ID 和岗位、事实期限及会话。须明确 tenant/app 与 principal 绑定、获批部门岗位、人工店铺范围、刷新/版本发布、离职撤权来源及维护人。缺字段、禁用、过期或刷新失败拒绝签发和写入。禁用登录角色替代事实或延长五分钟期限。受控只读职位观察未进入合成输入。见[登录](../apps/api/src/feishu-identity-provider.ts)、[事务边界](../apps/api/src/content-intake/transaction.ts)与[字段映射](reference-content-intake-p2-contract-handoff.md#职位来源与登录授权的当前映射2026-10-08)。
- **旧资料与保留。** direct-v1 无需审批 transport。旧 approval-v1 只读，缺依据、到期或撤销即拒绝使用、继承及回退，禁伪造通过。认领需原基线、旧键到登记来源及稳定编号的映射、未归属清单、B1 维护人确认、范围及切换/回退条件。执行器另验，未认领项保留。缺基线、同域未迁或范围冲突拒发布，禁用空目录、正文去重或自动归属绕过。保留期未批禁删历史。见[发布执行器](../packages/database/migrations/0024_intake_publication.sql)和[合成空目录 seed](../apps/api/tests/support/intake-synthetic-seed.ts)。

家族所有者串行集成材料、发布冲突、选择及迁移。并行接入禁改发布指针、catalog/lineage、共享合同及迁移序号。认领复用范围和家族校验。修改共用 `content-intake.integration.test.ts`、合成 seed/host 时协调负责人，复核事实期限、谱系和基线证据。

## 容量核对与历史保留（第二组）

四类对象共用 tenant 1 GiB：上传预留文件上限；服务端已知长度的报告/审核包预留实际长度（仍受输出上限约束）。已登记对象计实际字节；未采用、未知提交和清理失败计预留字节，不因等待时间自动释放。满额拒绝新对象，不影响已发布只读查询。失败/取消解析不能因为报告容量不足永久停留在 parsing；此时任务终结且无报告，解析结果为 `QUOTA_EXCEEDED`，已有候选不被替换。

在已批准的测试环境中，先构建 API，然后沿用既有干跑入口；仅传本次已获准的合成连接，不读取默认正式配置：

```bash
node scripts/content-retention.ts --group intake-objects --dsn "$SYNTHETIC_DATABASE_URL"
```

命令以只读一致快照返回已登记对象数量/字节、各预留状态的数量/占用及保护原因。`releasing` 表示已明确失败/重复对象的可重试释放；`reserved`/`persisted` 可能仍在进行或提交结果未知，必须保留。该输出是数据库账本核对，不代表完成整个磁盘的孤儿扫描；未知磁盘对象不删。`--apply`、与旧组混用、缺显式 DSN 均拒绝。历史保留期仍待确认，本轮没有批准历史删除或后台清理调度。验证明细与已知限制见[第二组证据](../evidence/qa/content-intake-p2-capacity/README.md)。

## 组织事实刷新离线验证

```sh
pnpm --filter @customer-agent/api test:intake:organization
```

Node 24、PG15 构建并验证合成原生形状、精确职位、回环 HTTP、共享令牌生命周期、版本登记/provenance、受限写入、原子撤权及资格消费。src 管观察、刷新和唯一 writer `apps/api/src/content-intake/organization/facts-writer.ts`。非 owner 只为已登记主体追加事实、推进版本及代际。登录、岗位授权和资格仍沿用原消费者。见[补齐证据](../evidence/qa/intake-parallel-recovery/runtime-completion/README.md)。

writer 只收可信内部快照，禁飞书原文或 renderer 输入。观察失败无快照。未知提交重试原快照及 `expectedFactsVersion`。历史回执不作现时授权，无新事实禁延时。实验 `http-transport.ts` 仅固定 `http://127.0.0.1:<port>`，令牌由合成方注入，短期驻内存。它管请求/响应预算、限流、取消、释放，禁重定向、隐式重试和环境凭据。生产组织刷新未接。证据限于合成观察，真实认证、限流、上游缓存、原子快照及即时离职另验。早期四项 PG 用管理池，用途池另有证据。见[组织刷新验收](../evidence/qa/intake-organization/README.md)、[观察交接](reference-content-intake-p2-contract-handoff.md#原生组织观察离线切片2026-10-08)、[原生观察证据](../evidence/qa/intake-organization/native-observer/README.md)、[HTTP 观察验收](../evidence/qa/intake-organization/http-transport/README.md)及[回收记录](../evidence/qa/intake-parallel-recovery/README.md)。

## 历史会话锁离线实验

```sh
CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/intake-runtime-boundary.integration.test.ts
```

旧 32 段隔离 PG15 用合成身份、空目录，退出关闭集群。实证 SELECT-only 拒绝旧锁、身份安全列 UPDATE 有风险，另验窄函数的非 owner 取锁、截止、撤销及权限。候选 SQL 禁入已有库或生产迁移。见[会话锁证据](../evidence/qa/intake-runtime-boundary/README.md)。

## 用途权限与装配依赖离线检查

依赖及锁文件未变时直接构建，用一次性 PG15。

```sh
pnpm build:services
CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/intake-runtime-assembly.test.ts tests/intake-runtime-assembly.integration.test.ts
```

同一历史基线上，测试用 `purpose-acl.sql` 建四用途 LOGIN 和 NOLOGIN 属主，`createPurposePrivilegeProbe` 留旧 SQL 探针，禁作迁移或生产 bootstrap。`createIntakeRuntimeAssembly` 验 parser、权限、来源模式和目录。缺认领只返回 `checked-not-activated`、`ready:false`。拒绝并发启动和取消或关闭后的迟到结果。调用方借还并关闭池，检查不能中止已发 SQL。见[补齐证据](../evidence/qa/intake-parallel-recovery/runtime-completion/README.md)及[实验接线](../apps/api/experiments/intake-runtime/INTEGRATION.md)。

service 专项依现行完整迁移及用途池，HTTP、剪贴板见下节。

```sh
CUSTOMER_AGENT_API_PG15_INTEGRATION=1 pnpm --filter @customer-agent/api exec vitest run tests/intake-runtime-consumers.integration.test.ts
```

## 正式用途合同贯穿合成 HTTP 与本机 Electron

`purpose-runtime` 应用现行完整目录，历史复跑为 35 段。四个合成低权 LOGIN 独立。组织池登记、双扫描并写带 provenance 的事实，原 business/usage/worker 消费。使用正式迁移、窄锁，旧安装器和 SQL 改写桥仅供实验。真实维护及登记范围、密钥托管、生产账号、实时飞书另验。

```sh
pnpm build
CUSTOMER_AGENT_INTAKE_SYNTHETIC_E2E=1 CUSTOMER_AGENT_INTAKE_PURPOSE_RUNTIME=1 pnpm --filter @customer-agent/desktop exec playwright test tests/e2e/content-intake-real-stack.spec.ts tests/e2e/content-intake-rollback-real-stack.spec.ts tests/e2e/content-intake-permissions-real-stack.spec.ts tests/e2e/content-intake-shop-directory-real-stack.spec.ts tests/e2e/content-intake-workspace-real-stack.spec.ts
```

Main 收齐名录后核对 shopId 集合等于授权店铺，同名附编号，更名或失效重读，失败提示并保留编号。名录仅显示，不增权或续期。历史 Mac 合成复跑五规格 8/8，见[复跑日志](../evidence/qa/intake-unified-workspace/electron-five-spec-rerun-2026-10-09.log)。专项数量、失败边界和日志见[合同合成接入证据](../evidence/qa/intake-parallel-recovery/runtime-formal/README.md)。
