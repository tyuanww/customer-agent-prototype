# Application API 启动配置与拒启矩阵

`DEV-M0-W3～W5` 基线与 `DEV-M1-W0～W5` 的本机 API 配置。真实身份、数据、桌面接线、部署和 `runtime activation` 依获批计划。

`G1A-E0`（`apps/api/tests/support/g1a-e0/`）仅显式测试使用一次性 PG15。不加载运行配置，不注册 API 路由，不进入 `apps/api/dist`。

## 1. 单一 profile

Profile 只读 `CUSTOMER_AGENT_PROFILE`，不由 `NODE_ENV` 或布尔开关组合。允许项仅绑 loopback。

| Profile | 当前结果 | 条件或原因 |
| --- | --- | --- |
| `demo` | 拒启 | `apps/desktop` 独立运行，不接 API 骨架 |
| `formal-dev` | 允许 | `AUTH_MODE=mock`，或 `feishu` 且三项飞书配置合法 |
| `test` | 允许 | 同 `formal-dev`，测试可用端口 `0` |
| `single-host` | 拒启 | DB、storage、auth、readiness 与部署门尚未闭合 |
| `multi-instance` | 拒启 | 共享存储、并发、worker 与 readiness 尚未闭合 |
| `production` | 配置层允许 | 同 `formal-dev`。P2 intake 正式装配按获批计划办理 |

组合根安装对应身份 provider。飞书配置缺项或不合法时拒启，返回 `auth_mode_not_available`。

### Mac 隔离口令试点

[启动器](how-to-development-ports.md)只在已有工程库使用口令模式。v2 由 `profile.json` 固定，v1 由 `CUSTOMER_AGENT_PILOT_IDENTITY_MODE=password` 选择。两者均把库名、OID 和 PG 启动时刻绑定给口令服务与 [API](../apps/api/src/stack-api-main.ts)。缺少入口时拒启。仅允许 `formal-dev` 或 `test`、`mock` 身份、产品会话和本机 Unix 套接字。`main.js` 与 `single-host` 规则不变。

[连接池](../apps/api/src/database-pool.ts)在交付新建或重连的物理连接前核验绑定。失配时拒绝连接，旧 API 的就绪和登录请求返回 503。复用连接仍核对权限，用户、店铺和版本授权独立验证。

## 2. 当前变量

私有 bootstrap 只供对应 repository 和 service factory。公开解析不保留环境。`StartedApi.config`、HTTP、日志不含私有值。合同来源为 `@customer-agent/contracts` provenance，`runtime_activated=false`。

| 变量 | 规则 |
| --- | --- |
| `CUSTOMER_AGENT_PROFILE` | 必填，取 §1 精确值 |
| `AUTH_MODE` | 必填，`mock` 或 `feishu`。飞书三项配置须合法 |
| `FEISHU_APP_ID` | 飞书模式必填，应用 ID 以 `cli_` 开头 |
| `FEISHU_APP_SECRET` | 飞书模式必填，仅私有 bootstrap，不记录 |
| `FEISHU_REDIRECT_URI` | 飞书模式必填，精确 `https://…/v1/auth/callback`，无 userinfo、query、fragment |
| `ROSTER_TENANT_ID` | 与 `ROSTER_APP_ID` 成对可省略，去空白后非空。空库首次登记名单时指定 tenant |
| `ROSTER_APP_ID` | 同上，指定 app。库里有唯一一对时用库值。只配一个、库里有多对、配置冲突均跳过登录投影，不推断历史主体 |
| `AUTH_SESSION_MODE` | 省略或 `mock` 使用进程内合成登录。`product` 启用持久会话，可公开。其它值及非 product 配产品身份均拒启 |
| `AUTH_DATABASE_URL` | product 必填，无特权登录仅属于 `app_backend_auth` |
| `AUTH_DB_POOL_MAX` | product 默认 `2` |
| `SYNTHETIC_IDENTITY_PROVIDER_ORIGIN` | mock + product 必填。精确 `http://127.0.0.1:port`，无凭据、路径、query、fragment。飞书模式可选，用于组合既有 loopback 口令提供方，提供时须合法 |
| `CUSTOMER_AGENT_API_HOST` | 省略默认 `127.0.0.1`，其它值拒启 |
| `CUSTOMER_AGENT_API_PORT` | `formal-dev`、`production` 默认 `3100`，`test` 默认 `0`。非零端口为 `1024..65535`。API、审核登录和本机身份地址均排除 [Mac 业务预留端口](reference-runtime-ports-and-release-layout.md#端口合同)。仅 test 可用 `0`，product 须显式指定非零端口 |
| `CUSTOMER_AGENT_BUILD_VERSION` | 默认 `dev-m0`，1–64 位安全版本字符。合法值进入 `/health.version` |
| `DATABASE_URL` | 必填，runtime 登录 DSN |
| `CONTENT_ADMIN_DATABASE_URL` | 必填，独立 `app_content_admin` 登录 DSN。T4 发布和回退复用该池 |
| `DB_POOL_MAX` | runtime 默认 `18`，product 为 `16`，再配审核池时为 `12` |
| `CONTENT_ADMIN_DB_POOL_MAX` | admin 默认 `2` |
| `DB_CONNECTION_TIMEOUT_MS` | 默认 `2000`，范围 `1..10000`，约束获取连接 |
| `DB_READINESS_TIMEOUT_MS` | 默认 `2000`，范围 `1..10000`，约束 readiness 响应、query timeout、statement timeout |
| `IDEMPOTENCY_HMAC_KEYS` | 必填，JSON 对象。1–4 个 `hmac-*` 版本各对应 32–128 UTF-8 字节的私有材料，不记录 |
| `IDEMPOTENCY_HMAC_CURRENT_VERSION` | 必填，须命中 key ring。历史版本只用于 TTL 内重放 |
| `LOG_HASH_KEY` | 必填，32–128 UTF-8 字节，只用于脱敏 query 指纹。不得复用幂等密钥，不记录 |
| `LOG_HASH_KEY_VERSION` | 必填，独立 `hmac-*` 版本 |
| `CONTENT_OBJECT_STORE_DIR` | 可省略。指定本机绝对路径以存放不可变 CSV/XLSX。缺省时导入 503、storage 为 `not_ready`，不增池。已配置时 `/ready` 实际执行 persist/read/verify |
| `CONTENT_REVIEW_DATABASE_URL` | 可省略，指定时须为 product。无特权登录仅属于 `app_backend_review`。缺省时审核路由 503 |
| `CONTENT_REVIEW_DB_POOL_MAX` | 默认 `2`。配置审核池时四池合计最多 `18`，预留 `2` 给独立 worker |
| `CONTENT_WORKER_DATABASE_URL` | 可省略，无特权登录仅属于 `app_backend_worker`。仅 worker 进程开池 |
| `CONTENT_WORKER_DB_POOL_MAX` | 默认 `2`，独立进程，不计入 API 池合计 |
| `CUSTOMER_AGENT_QUERY_MODE` | 默认 `unified`。`intake-compat` 用现有 intake FAQ 及独立 SOP，普通 search 返回 503。空白、未知值拒启。配置私有，`/ready` 模式头可读 |
| `INTAKE_BUSINESS_DATABASE_URL`、`INTAKE_USAGE_DATABASE_URL`、`INTAKE_WORKER_DATABASE_URL` | 任一出现或选 `intake-compat`，均须三项齐全、有 product 身份及对象目录。各池执行 purpose guard，固定上限 `2`，沿用连接超时，独立于传统预算 |
| `CONTENT_INTENT_TAXONOMY_VERSION`、`CONTENT_INTENT_ID` | worker 合成意图引用，缺省为合成 T3 固定值 |
| `CONTENT_REVIEW_LEAD_SUBJECT`、`CONTENT_REVIEW_MANAGER_SUBJECT`、`CONTENT_REVIEW_EVIDENCE_ID` | 合成预承诺。worker 将已知审核主体摘要和证据 ID 编入 hash，使 parked `content_hash` 等于 finalize 后的治理快照，不写入 parked JSON |

池上限配置为 `1..20` 的正整数。传统 API 池合计最多 `20`。各用途 DSN 和登录独立，host、port、database 目标一致。

### PostgreSQL DSN

- 所有数据库变量共用同一解析器。只接受 `postgres:` 或 `postgresql:`，须有非空登录名和数据库路径。URL 主机只接受 `localhost`、`127.0.0.1`，两者按不同值比较。拒绝原始空白、控制字符、非法百分号编码、解码后的 NUL、fragment 以及端口 `0`。密码中的空格须编码。
- 禁止驱动控制参数。唯一例外是工程 PG15 的 Unix socket，用一个 `host` 参数指定绝对目录，可加一个非零 `port`，范围 `1..65535`。socket 的 query `port` 优先于 URL 端口。两处均未给端口时，显式固定为 `5432`，不取进程 `PGPORT`。TCP 同样固定缺省端口。
- 按 `pg` 解码后比对登录和数据库名。Release 预检的 `configurationSha256` 仍使用带 `/` 的数据库路径。常规无转义路径的目标投影不变。旧路径如含可解码转义，须重核指纹和发布证明。环境文件摘要仍按原文件计算。配置目标一致仍须以实际连接确认 PG 实例。

## 3. 启动顺序

1. 读取环境快照。`parseApiRuntimeConfig` 核对 profile、auth、监听和版本。`parseApiPrivateBootstrapConfig` 核对私有 DSN、查询模式、预算和两类 HMAC。失败时 `CONFIG_INVALID`，不建池或 Fastify、不注册、不监听。
2. 分别创建 runtime、policy-admin `pg.Pool`。`ServiceRepository`、`PolicyAdminRepository` 进入 `createApiApp`。注册 health、ready、身份、policy、合成 search 和 events，监听 `127.0.0.1`。Fastify 关闭或启动失败时幂等关池。
3. `startApi` 的快照供能力池、产品身份及名单共用。API 只复查 runtime、admin 能力，不跑 migration 或读取其私有 ledger。安装和完整后验由 `@customer-agent/database` migration-owner 控制面负责。

`GET /health` 只查事件循环，不访问依赖，不返回 profile、auth、合同 ID 或依赖详情。发送前核验冻结的 `HealthResponse`。关闭自动 HEAD，`HEAD /health` 及未声明方法返回 404。

`GET /ready` 的 DB 探针最多一条只读 SQL。`database` 查连接和查询。`schema` 核验 PG15、冻结的 `schema.v1.15` comment 和 15 项定义的 SHA-256（search、12 个传递函数、2 个可信视图），含公开 Question mapper、ready-no-hit 上下文。`digest(bytea,text)` 须属 `pgcrypto` 且同 owner。

runtime 登录须无特权，仅属于 `app_runtime`，无 `ADMIN OPTION`，且不得被其它角色继承。`app_runtime`、`cs_ai_definer` 须 NOLOGIN 且无 superuser、create、replication、bypass-RLS 特权。definer 不得继承其它角色或被继承。探针核对数据库 owner、危险 ACL 和全部非系统 schema、表、列、类型、函数、default ACL、parameter ACL。`app_runtime` 授权须精确匹配冻结清单，`session_replication_role` 须为 `origin`。登录账号或 PUBLIC 多余直授、归属对象、缺权、多授或可转授均拒绝。

并发共用在途探针，无 TTL 缓存。`GET /v1/policy` 读 flag 同 SQL 复查。auth 由身份服务证明，storage 由 persist/read/verify 证明，content 由无副作用的 `search_recommendable_scripts` 证明。未接线为 `not_ready`。announce current、snapshot、ack 共用 runtime 池。

`intake-compat` 的 `/ready` 每次读当前 intake 目录，复用资格发行的整版来源、family、批准门禁。五项通过时返回 200 和 `x-customer-agent-query-mode: intake-compat`。查询仍逐条核验 SOP 事实、权限、媒体。`unified` 检查普通索引完整性及发布后刷新。

`POST /v1/policy/flags` 限服务端验证的 Owner 进入管理 repository。`rewrite=true`、`auto_send=true` 在选池前返回 403。写入 SQL 验证登录无特权，是 `app_content_admin` 唯一直接非管理成员，不继承 `app_runtime`，也不被继承。能力角色和 `cs_ai_definer` 须 NOLOGIN、无特权、成员关系封闭。仅在 owner、SECURITY DEFINER、search_path、volatility、精确 ACL 与定义指纹匹配时调用唯一写入口 `set_policy_flag`。runtime 登录直调得到 42501。混合角色、多余管理成员、反向继承或函数漂移均拒绝。

DEV-M1 W3/W4 Search 与 Events 使用 DB replay/fencing、候选四元组和 first-wins 终态。仅限 synthetic，真实 collection mode 与桌面调用关闭。

## 4. 失败输出

`CONFIG_INVALID` 由 Problem、Cause、Fix、Docs、Diagnostic 五段组成。Cause 仅含字段名及稳定 reason，不含输入或原始异常。通过配置后若监听失败，返回 `STARTUP_FAILED`。已知原因包括 `listen_address_in_use`、`listen_permission_denied`、`listen_address_unavailable`、`process_file_limit_reached`、`system_file_limit_reached`，其余为 `unclassified_startup_failure`。

连接失败、资源不足、锁不可用、查询取消或超时、数据库关闭归一为带 `Retry-After` 的 503。未知数据库失败保持稳定 500，未捕获请求异常返回合同化 `INTERNAL` 500。DB、query、idle-client 异常或超时降低 database、schema readiness，HTTP 不回显异常。日志只记固定 diagnostic code 和合法五位 SQLSTATE，不含 DSN、SQL、正文或原始 message。pool 淘汰 idle client 时仅记诊断，下次实际重查。SIGINT、SIGTERM 关闭失败返回 `SHUTDOWN_FAILED` 和受控 signal reason。Diagnostic 只关联本次失败，不暗示外部日志系统。

Intake 遇 `55P03` 内容锁等待失败并回滚后，返回 `503 OVERLOADED`。客户端按 `COMMIT_UNKNOWN` 恢复原请求。提交中断或回滚失败沿用结果未知的处理。

稳定配置 reason 为 `missing`、`invalid`、`profile_not_service`、`profile_not_available`、`auth_mode_not_available`、`external_bind_not_allowed`。

M1/M2 新增 capability 共用解析边界和 repository。route 不复制 pool、SQL、secret、readiness 规则。出现第二个真实 worker 或 DB 消费者时再评估共享包，不预建转发层。

## 5. T1 合成产品会话边界

T1 初始切片限 `formal-dev`、`test` 和 loopback。profile 和飞书条件见 §1，身份及可选口令见[架构参考](reference-project-architecture.md#t1-身份所有权)。product 须显式装配专用身份服务。callback 固定到非零 API 端口的 `/v1/auth/callback`。身份和业务路由共用异步鉴权。DB 失败只报 503，不报 mock 成功或密码错误。

auth 池独立，沿用连接等待。SQL statement/query 上限 `3s`、`3.5s`。事务验证无特权登录和唯一能力角色，再执行 `SET LOCAL ROLE app_backend_auth`。不暴露角色或直读身份私表。T1 合成 provider 限本机 wire，交换 `5s`、可取消、最多 4096 字节，拒绝重定向和非 synthetic 收据。关闭时取消 provider 请求并关能力池。

登录请求最长 5 分钟，会话绝对有效期 15 分钟，不续期。callback 消费 state 后交换 code，DB 事务不跨网络。中断后等待到期再登录。冻结 SQL 原子兑换、建会话并消费请求，丢响应不重放 bearer。鉴权查绑定、角色、禁用及过期，重复 logout 无副作用。身份路由用 `no-store`、封闭 `CandidateError`，HTML 完成页不回显 provider 输入。

合成限流按进程计。create、callback、exchange、logout 每分钟为 20、40、120、120，用四个固定窗口，无客户端可控的无限键表。限流不跨进程及重启，部署前另定。T1 不证明审核、worker、发布、storage、content 就绪。
