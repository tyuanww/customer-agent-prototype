# 如何管理生产身份与业务授权

这份操作说明对应 0077 的身份边界。它描述初始化合同，不表示杭州已经部署 0077，也不表示主账号、Feishu 候选或任何业务授权已经发出。当前权限决策见[职位名单权限模型](reference-job-roster-permission-model.md)。

管理流程只有一条主线：

1. 复用唯一的 `production-admin` 主体作为独立主账号。
2. 给该主体配置受限岗位和私有口令，登录后只刷新事实。
3. 主账号在权限页面预览后授予或撤销业务授权。
4. Feishu OAuth 可以登记最低候选，但登录不会自动发出授权。

## 首次登记独立管理账号

库中尚无主账号时，数据库所有者可以用 `scripts/ops/register-first-production-admin.mjs` 登记一份经组织核验的独立管理身份。版本一要求已有该人的启用状态 owner 绑定和启用状态 owner 账号行。本人身份与管理用途由组织核验，可以由同一人分别使用独立管理账号和坐席。

登记文件是私有 JSON。组织核验方交付原文件，并通过受控数据库配置将原始字节的 SHA-256 独立登记为目标数据库的 `customer_agent.first_admin_record_sha256`。命令从 PostgreSQL 的数据库级配置读取这一摘要。现场办理前应确认这份配置及身份记录的来源。摘要把程序消费的原文件绑定到已审核的决定，核验人对决定的真实性负责。

| 字段 | 取值 |
| --- | --- |
| `purpose`、`version` | 固定为 `customer-agent:first-production-admin` 和数字 `1` |
| `databaseName`、`tenantId`、`appId` | 本次登记的数据库、租户与应用 |
| `bindingId`、`authorizationVersion` | 已核验的专用 owner 绑定及其当前版本，版本用正整数字符串 |
| `departmentId` | 本次主账号岗位对应的受控部门 |
| `verifiedAt`、`validUntil` | 身份核验时间和有效截止，使用带毫秒的 UTC 时间，窗口最长 24 小时 |

杭州测试环境首次创建绑定时，使用版本二。该版本只接受 `wsl-test` 的 `customer_agent_intake_test`，沿用上表的用途、环境、租户、应用、部门和时限字段。用 `ownerSubjectSha256` 和 `ownerDisplayName` 替换 `bindingId` 和 `authorizationVersion`。前者是组织已核验人员的企业飞书身份摘要，后者是该人员的显示名。批准摘要仍由受控流程核对并单独登记。

通过版本二办理时，命令为该人员导出专用绑定标识，在一次事务中建立账号、绑定和管理岗位。预览返回相同的绑定标识。已有冲突或停用的独立管理绑定会阻止新建。账号口令和业务授权按各自流程办理。

登记文件的时间窗约束首次登记和首条身份事实。坐席的查询截止由业务授权另行指定。先在受控副本预览。下例中的两个变量指向已有、获准使用的本机副本和受控登记文件。

```sh
CUSTOMER_AGENT_STACK_ROOT="${CONTROLLED_COPY_STACK_ROOT:?请指定隔离副本}" \
  node scripts/ops/register-first-production-admin.mjs \
  --record "${VERIFIED_ADMIN_RECORD:?请指定受控登记文件的绝对路径}"
```

预览在只读事务中完成。取得目标环境的登记授权后，在相同命令末尾加 `--apply`。首次执行建立管理员主体、首条身份事实和固定岗位。在核验窗口内重试相同登记会保留原岗位及登录后已刷新的事实。如果其他主体在同一应用和部门已持有主账号岗位事实，登记会停止。已有其他主账号、账号被占用或已禁用、文件过期或与已审核摘要不符时，先复核原记录。

口令试点停栈后同步升级[启动器](../scripts/synthetic-stack/stack.ts)、口令服务与 API。测试 systemd 单元设置 `Environment=CUSTOMER_AGENT_PILOT_IDENTITY_MODE=password`。Mac v1 每次显式传入该变量，v2 在[配置中固定口令登录](how-to-development-ports.md#mac-合成栈)。两版均用 `start --existing-database`。`api.env` 拒绝此变量，`--no-seed` 仍会初始化和迁移。

试点禁用飞书、审核登录端口和非产品会话。口令文件须为当前用户独占的 `0600` 普通文件。发码、换码、首次改密复核文件与数据库资格，拒绝预置绑定。

Mac 按启动输出运行桌面，保留 `CUSTOMER_AGENT_DESKTOP_LOGIN_MODE=account`。已有库启动不改桌面文件。用 `desktop` 或 `packaged-profile` 在运行中更新 `loginMode` 后重开桌面。只填地址、旧配置及 v1 停栈导出仍显示双入口。v2 停栈拒绝导出。启动新 worker 前验证登录服务、API 就绪和查询模式，交接前联合复查。

Mac 仅接受本机 Host。`--registered-only <库名:库OID:PG启动时间> <端口>` 与 [API 共用数据库标识](reference-api-runtime-config.md#mac-隔离口令试点)，其他平台仍传库名。`/health` 只查存活。启动、复用和在线交接要求口令服务 `GET /ready` 返回 204，代表至少一个非预置绑定通过当前库检查。探针不验密、不发码、不授权。503 时查文件、岗位与数据库连接。重启 PG 或同名换库后核准数据库，停栈再启动全部服务。

## 初始化前核对

数据库初始化人员先确认以下条件，再配置主账号：

- 目标库已应用 `0076_authorization_decision` 和 `0077_manual_identity_grants`。
- `content_intake.policy_versions` 已有该 tenant/app 的唯一当前策略。
- 数据库里只有一个 enabled `production-admin` 主体，并且它对应 enabled `synthetic` owner binding。
- 该主体和 binding 已存在于数据库中。初始化函数不会补建身份。
- `public.app_users` 已有该主体的 active `owner` 账号行和显示名。`configure_production_admin_post` 和授权 bootstrap 均不创建这个主账号行。新 Feishu 用户的姓名登记是下面说明的独立路径。

若主账号仅缺 `app_users` 行，可由受控初始化调用既有 `backend_identity.set_operator_display_name(binding_id, display_name)`，依据已验证的 owner binding 创建首个姓名行，再复核其 role 和 active 状态。已有非 owner 或禁用账号必须停止，不能通过姓名更新提升或启用账号。其他条件任一项不成立时停止初始化。不要新建第二个 `production-admin`，也不要为提高成功率临时放宽唯一性检查。

## 运行环境

身份链使用现有配置通道，不新增第二套渠道：

| 配置 | 通道 | 合同 |
| --- | --- | --- |
| `AUTH_MODE=feishu` | `feishu.env` | Feishu OAuth 身份提供方 |
| `FEISHU_APP_ID` | `feishu.env` | Feishu 应用标识，不回显 |
| `FEISHU_APP_SECRET` | `feishu.env` | 只进入私有身份 bootstrap，不记录 |
| `FEISHU_REDIRECT_URI` | `feishu.env` | 精确指向 `/v1/auth/callback` |
| `FEISHU_BINDINGS` | `feishu.env` | 可选的启动绑定预置，不创建授权 |
| `AUTH_SESSION_MODE=product` | `api.env` | 启用持久产品会话 |
| `CUSTOMER_AGENT_STACK_ROOT` | 服务进程环境 | 定位 `password-accounts.json` |

`FEISHU_BINDINGS` 为空不会阻止 OAuth 后登记新的 `feishu-candidate`。不要把已知 open_id 硬编码成候选名单；OAuth 返回的 open_id 才是外部身份键。

## 配置主账号岗位

以下是受控初始化的函数合同，不包含生产值：

```text
backend_identity.configure_production_admin_post(
  admin_principal_id,
  admin_department_id,
  assigned_by
)
```

- `admin_principal_id` 是现有唯一 `production-admin` 主体，不是登录名、open_id 或口令文件里的 `bindingId`。
- `admin_department_id` 是内部受控岗位使用的部门标识。
- `assigned_by` 记录受控初始化来源，长度为 1 到 128 个字符。
- 函数只为该主体写入固定 `job-master-account` 岗位和 `director` role rule。
- 函数不创建主体、binding、口令、Feishu 身份或业务 grant。
- 函数执行权没有授予 `PUBLIC`、`intake_business`、`app_backend_auth` 或 `app_runtime`。由数据库所有者通过受控初始化通道执行。

调用后读取返回状态：

| 状态 | 含义 |
| --- | --- |
| `configured` | 岗位和匹配的 role rule 已存在 |
| `missing` | 指定主体不是现有、启用的唯一 production admin |
| `conflict` | 唯一性、岗位或策略版本不一致 |
| `policy-pending` | tenant/app 的当前策略尚未建立 |
| `invalid` | 参数格式不合法 |

只有 `configured` 才能进入下一步。不要把 `conflict` 当作可重试的瞬时错误。

主账号初始化不读取 `PRODUCTION_ADMIN_*` 环境变量。上述三个值是一次性初始化参数，由受控数据库通道传入。不要把它们持久化为服务端环境键，也不要让运行时调用该函数。

## Bootstrap 主账号的授权范围

先在受控生产副本核对主账号岗位、active owner 账号行和当前事实。岗位配置不会刷新事实。已有登录或受控事实投影必须产生仍有效的 `job-master-account` 事实。bootstrap 不建立账号、不设置密码、不刷新事实，也不授予任何其他主体权限。

使用 `scripts/ops/bootstrap-issuer-authority.mjs`。脚本连接指定 stack profile 的 Unix socket，以 `stack_owner` 执行。当前数据库所有者必须就是该连接角色；其他 superuser 也不能替代数据库所有者检查。

新增根业务权时，显式提供 `--sources`、`--actions` 和 `--scopes`。每个 source 必须属于选中的 scope，每个 scope 必须有选中的 source。以下命令中的环境变量必须指向已准备好的隔离副本 profile 目录，不能指向生产 stack。先核对这个目录里的 `profile.json`。

```sh
CUSTOMER_AGENT_STACK_ROOT="${CONTROLLED_COPY_STACK_ROOT:?请先指定隔离副本的 profile 目录}" \
  node scripts/ops/bootstrap-issuer-authority.mjs \
  --principal principal-menokin-admin \
  --actions query \
  --scopes scope-menokin-product \
  --sources src-menokin-sop-v2 \
  --expires-days 30 \
  --reason '受控主账号初始化，仅授予批准的查询来源。' \
  --dry-run
```

此例只预览一个 product 范围的查询来源。来源 ID 中的 `sop` 不改变其实际 scope，也不表示其他域已经准入。不要把示例扩展为全库来源名单。输出 `DRY_RUN`、`created: 0` 和逐行 `plan`，`wouldCreate` 表示实际执行时拟新增的行数。预览使用只读事务，不通过试写再回滚来模拟。预览不代表执行获准，也不能证明已有内容已经进入新查询链路。

实际执行须处于已授权的对应副本或生产范围，再使用相同选择参数去掉 `--dry-run`；现有授权已覆盖时不重复确认。脚本在一个 READ COMMITTED 事务内获取 `backend_review.lock_content()`，重新校验全部前提后提交。并发执行会串行检查。任一插入或后验失败会回滚整批写入。

普通 bootstrap 支持两种调用方式。

- 不传 `--sources` 时，保持原 allocation-only 调用形状。`--actions` 默认全部八个动作，`--scopes` 默认当前 tenant/app 的全部范围。仍要求唯一受控主账号，不允许给任意主体初始化。此模式不产生 business 权限。
- 传 `--sources` 时，只为白名单来源和动作补齐来源级 allocation 与根 business。已有可用的 scope allocation 会复用，不新建更大的 allocation。所有 business grant 的 recipient 和 steward 都是主账号。

business grant 不允许自签。脚本复用同 tenant/app 已存在的规范 `content-intake-system / query-signer` 主体作为签发记录。它不调用自动发权函数、不新建系统主体，也不向系统主体授予权限。系统签发主体不存在或已禁用时停止。

脚本按 `authorization_sources` 判断当前有效业务来源，并核对支撑它的根 grant：

- 有当前有效根 grant 时原样保留，包括原 ID、期限、范围和版本。增大 `--expires-days` 不会续期已有根 grant。
- 只有 parented grant 时停止并报告 `existing authority requires review`。不把依赖父授权的权限静默升级为独立根权限。
- 有失效、撤销、未生效或策略印记失配的历史匹配行，且没有有效根 grant 时停止。不会续签、改写历史、重新挂父授权或恢复子 grant。
- 没有匹配行且没有当前有效业务权限时，才插入新的白名单根 grant。

新 grant 的期限为 1 到 365 天，默认 30 天。实际请求仍受事实有效期、角色上限和来源资格限制。`query` 要求当前 policy、store-set 及未过期的成员记录，并写入当前版本印记。bootstrap 不发布内容，不切换来源 mode，也不修改这些策略或集合。

增加岗位规则等操作推进策略版本时，数据库会复核主账号岗位、签发人、来源集合和授权有效期，并为仍有效的规范签发查询根授权更新策略印记。门店集合版本变更或旧策略印记已失配时，按受控恢复流程审阅。

完成受控写入后，再用真实业务 API 验证主账号对候选发权、候选查询和撤销。仅看到 `DONE` 不能代替产品验收。脚本重复执行不改动候选授权，也不恢复已撤销的子授权。

## 恢复主账号查询根授权的策略印记

在已应用查询根授权修复迁移的隔离副本中，以数据库所有者执行。先核对待恢复的每条授权 ID、来源、范围、起止时间和原策略版本。只选择当前门店集合仍批准且未过期、未撤销的原授权。已过期的授权进入续期审批。

在普通 bootstrap 命令的显式主账号、`--actions query`、`--scopes` 和 `--sources` 后增加 `--repair-query-policy 32:33`、与来源一一对应的 `--grant-ids`、记录本次据以恢复的批准的 `--reason`，以及 `--dry-run`。显式设置隔离副本的 `CUSTOMER_AGENT_STACK_ROOT`，省略 `--expires-days`。具体执行时用本次批准的两段连续策略版本和原授权 ID。

预览应返回 `DRY_RUN` 和 `ELIGIBLE`。核对 `counts.selected` 与 `counts.wouldRestamp`，记录执行前的有效来源计数并保留受控恢复点。取得指定环境的写入授权后，按原参数移除 `--dry-run`。核对 `RESTAMPED`、更新计数和业务来源计数。以同一参数重试时，`ALREADY_CURRENT` 表示此前操作的授权仍有效。

策略版本变化返回 `QUERY_POLICY_VERSION_CHANGED`。任一原授权不再符合当前资格返回 `QUERY_POLICY_ROOTS_INELIGIBLE`，整批恢复停止。历史保留原授权条目和这次策略印记变更。发生错误时先核对事务是否已提交。遇到已提交但业务读回不符时，使用预先保留的恢复点按获批恢复流程处置。

## 续期已到期的主账号查询授权

取得按来源和期限批准的续期决定后，使用同一个受控入口。提供 `--renew-query-roots`、`--actions query`、`--principal`、`--scopes`、`--sources`、准确的历史 `--grant-ids`、批准中的 `--expires-days` 和 `--reason`。先用显式的隔离 profile 执行 `--dry-run`。核对 `plan` 的来源、原授权 ID 和拟写入条数。

续期保留原记录，为仍在当前策略及门店集合中的已到期查询根新增同范围记录。新期限从执行时起算。已撤销的根、依赖父授权的记录和已有其他有效授权的同范围同来源均拒绝。新增授权要求来源有效期覆盖所求期限。

逐条核对 `plan` 的 `startsAt` 和 `expiresAt`。对拟新增授权，预览显示拟写入时间，执行结果显示数据库保存的时间。相同参数重试仅在已有续期记录仍符合当前策略和门店集合时返回 `keep`，显示该续期记录的实际窗口。已生效的续期记录随策略更新后仍可读回。批次中存在不同截止时间时，顶层 `expiresAt` 为 `null`，以逐条回执为准。执行后用主账号从正式业务入口核对查询来源并完成实机查询。

## 续期已到期的主账号 FAQ 授权

取得按来源、动作和期限批准的续期决定后，使用 `--renew-faq-roots`。显式提供 `--principal`、`--actions`、`--scopes`、`--sources`、`--grant-ids`、`--expires-days` 和 `--reason`。动作限 `content-manage`、`import`、`source-confirm`、`review` 和 `publish`。其中 `content-manage` 用于查看候选和材料，按来源单独核对。来源限四个 FAQ 域中处于 `v2-preview` 或 `v2-active` 的 Excel 来源。当前登记须使用 `faq-p1.1` 模板和 `intake-p1.1` 规则，SOP 别名标记 `sop-not-imported` 会使预览失败。

先将 `CUSTOMER_AGENT_STACK_ROOT` 指向隔离副本，再加 `--dry-run` 预览。逐一核对每个来源及动作的计划。

- 每个组合提供一条已到期、未撤销的来源级 business 根授权 ID。原始签发者须为规范系统签发主体，接收者和管理者须为主账号。
- 每个组合提供相符的已到期、未撤销的来源级 allocation 根授权 ID，或复用覆盖此次期限的现有范围级 allocation。原始签发者、接收者和管理者须为主账号。复用的授权显示为 `keep`，带原有 `existingGrantId` 和实际有效期，`coveredSourceId` 指明其覆盖的所选来源。
- 如果现有范围级 allocation 的期限不足，且批准允许建立来源级 allocation，添加 `--allow-faq-source-allocation`。计划用 `basisBusinessGrantId` 指向获批的来源级 business 历史 ID，用 `overlappingScopeAllocationId` 标识仍有效的范围级 allocation。新 allocation 覆盖同一来源、同一动作和本次完整期限，既有范围授权及其子授权继续沿原期限生效。
- `create` 项的 `previousGrantId` 或 `basisBusinessGrantId` 必须逐条对应批准中的历史 ID。核对 `wouldCreate` 和每条的 `startsAt`、`expiresAt`。预览中的拟写入有效期按预览时间计算。

获得指定环境的写入授权后，使用同一组选择参数并移除 `--dry-run`。脚本保留原记录和历史，按同一范围及动作新增续期记录，并在提交前逐项验证实际授权。计划不完整、授权发生重叠或 allocation 期限不足时，整批停止。对于已生效的续期，使用相同参数重试返回 `keep` 和数据库保存的有效期。再次到期时，新的续期批准须引用最后一条已到期的授权。执行后用主账号在业务入口核对对应来源和动作。

## 登记私有口令

口令属于 `CUSTOMER_AGENT_STACK_ROOT/password-accounts.json`，不进入 PostgreSQL、Git、环境变量、日志或终端回放。该文件权限为 `0600`，每个有效行只包含 `username`、`bindingId`、`salt` 和 `hash`。由受控账号初始化流程写入，不在文档或仓库中保存明文口令。

主账号口令还要求数据库 `content_intake.password_login_allowed(binding_id)` 返回 `true`。该函数要求：

- binding 是 enabled `synthetic` owner binding。
- binding 对应唯一 enabled `production-admin` 主体。
- 该主体的 `seat_posts.job_id` 是 `job-master-account`。
- 对应 `role_rules.role` 是 `director`。

持有口令不会获得管理员角色或业务授权。文件读取或资格查询故障时，`POST /password` 返回 503。绑定、岗位或唯一性不符返回 401。

若需要轮换口令，替换该账号的 salt 和 hash，保留原用户名和 binding。不要向 Git、工单正文、聊天记录或 shell 历史粘贴明文口令。

## 配置 Feishu 候选

Feishu OAuth 的最低登记依赖以下运行时环境键：

| 环境键 | 合同 |
| --- | --- |
| `ROSTER_TENANT_ID` | 内部 tenant，必须与 `ROSTER_APP_ID` 成对非空 |
| `ROSTER_APP_ID` | 内部应用，必须与 `ROSTER_TENANT_ID` 成对非空 |
| `ROSTER_CANDIDATE_DEPARTMENT_ID` | 内部候选部门，不是 Feishu 通讯录部门 |
| `ROSTER_CANDIDATE_JOB_ID` | 内部候选岗位，不是 Feishu 职务原文 |

四个键只接受 `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`。候选部门和岗位必须在同一 tenant/app 下已有 `role = 'agent'` 的 `role_rules` 行；登录不会新建策略。

这四个值属于部署身份配置，不是秘密。把四个键写入 stack 的 `api.env`。仅设置 systemd 父进程环境不会进入 API 子进程的配置，不足以启用候选登记。不回显、不拼接进日志，也不作为授权主体 ID。缺少目录权限时，OAuth 仍可登记 `feishu-candidate`；候选只获得内部最低岗位事实，身份仍没有业务权限。

如果目录读取成功，并且职务稳定命中正式 `JOB_ROSTER` 和 `role_rules`，候选可以提升为 `feishu-job-roster`。这仍然只写身份和事实，不写 grant。

候选重复登记不会读取或复制旧 facts。若前一次目录结果明确为离职，或确认流程把候选事实设为 disabled，后续目录读取失败时只能返回 `inactive`，不能把事实改回 `true`。

## 授予与撤销

1. 主账号使用私有口令登录。
2. 打开权限页，选择目标主体、店铺、动作和期限。
3. 先预览。预览只返回计划，不写授权。
4. 确认保存。服务端重新检查签发人当前事实、角色上限、父授权、目标事实和当前策略。
5. 撤销时使用同一权限页面的显式撤权命令。不要删除 grant 行，也不要直接改历史。

主账号给 Feishu 候选授予 `query` 后，候选下一次请求才读取到新授权。候选重新登录不会复制或恢复授权；已撤销的 grant 仍保持撤销。

Feishu 身份和独立主账号默认是两个主体。OAuth 登录不会自动把两个身份合并，也不会把 Feishu 登录人提升为 production admin。需要把 Feishu open_id 接到既有主体时，走单独、获批的身份链接流程，并重新核验主体、主体类型和授权范围。

## 姓名和显示

`public.app_users.display_name` 是操作者姓名的唯一来源。Feishu provider 在进程内把本次用户名交给 auth callback。`app_backend_auth` 调用 `backend_identity.set_operator_display_name(binding_id, name)`。函数从 enabled binding 读取 `user_id` 和 `role`，首次登记时插入 `app_users` 行。已有行发生冲突时只更新 `display_name`，保留原来的 `role` 和 `is_active`。函数不根据用户名推导或填写 `feishu_open_id`。

`principal` 鉴权不读取姓名。人员目录的 `registeredPrincipalPage` 才关联 `app_users`。业务角色中仅 `intake_business` 获得 `user_id`、`display_name` 两列的 SELECT 权限，不获得 `role`、`is_active` 的读取权。使用同一数据库角色的受限 publisher 也具有这两列权限，但发布鉴权不依赖姓名。

姓名不写入 `content_intake.principals`、`principal_facts`、`subject_bindings` 或 `grants`。候选页面固定显示「已登记候选（岗位待核实）」，这不代表 HR 职务或姓名。

## 定时刷新

`customer-agent-roster-refresh.timer` 只刷新仍然有正式职务事实的 `feishu-job-roster` 主体。脚本保持 4 分钟运维节奏，并在距到期 10 分钟以内才续写 24 小时事实，给定时器留出至少两个 tick 的余量。

定时器不刷新候选、不刷新主账号，也不签发业务授权。旧 `issue_roster_query` 函数保留仅为迁移历史；0077 已收回 `intake_business` 的执行权，stale timer 调用会 fail-closed。

## 核验

用只读查询确认身份链，不输出口令、Feishu 原始资料或不必要的个人信息：

```sql
SELECT identity_scope, count(*) AS principals
FROM content_intake.principals
GROUP BY identity_scope
ORDER BY identity_scope;

SELECT enabled, btrim(provider) AS provider, btrim(role) AS role, count(*) AS bindings
FROM backend_identity.subject_bindings
GROUP BY enabled, provider, role
ORDER BY enabled DESC, provider, role;

SELECT
  post.job_id,
  rule.role,
  facts.enabled,
  facts.checked_at,
  facts.valid_until
FROM content_intake.seat_posts AS post
JOIN content_intake.role_rules AS rule
  ON rule.tenant_id = post.tenant_id
 AND rule.app_id = post.app_id
 AND rule.department_id = post.department_id
 AND rule.job_id = post.job_id
JOIN content_intake.principal_facts AS facts
  ON facts.principal_id = post.principal_id
JOIN content_intake.principals AS person
  ON person.principal_id = post.principal_id
 AND person.current_facts_version = facts.facts_version
WHERE person.identity_scope = 'production-admin';
```

`production-admin` 的总数必须为 1。岗位必须是 `job-master-account`，role 必须是 `director`，登录后事实必须在未来 24 小时内。若总数不是 1、岗位不匹配或事实窗口无覆盖，停止授权操作。

最后从客户端验证：

- 主账号口令登录成功，并且 `/v1/auth/me` 返回 `owner`。
- 权限页能预览、保存并撤销一个测试范围内的授权。
- 重新登录不会恢复已撤销授权。
- Feishu 无目录权限时仍能以候选登记，业务动作保持拒绝。
- 目标获授后下一次请求才可用，授权到期或撤销后立即拒绝。

以上检查没有连接到杭州执行，因此不能作为生产部署或业务验收证据。
