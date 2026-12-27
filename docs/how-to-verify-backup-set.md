# 验证备份集

适用实现与恢复边界见[备份与恢复演练](reference-backup-and-restore.md)。先使用合成 PG15 验证，再在已授权的受控环境对真实库做只读备份与隔离恢复。真实备份和业务文件不得复制进产品仓。

## 合成验证

使用项目 Node.js 24 和锁定的 pnpm。指定已安装 PostgreSQL 15 的 bin 目录。

```sh
export CUSTOMER_AGENT_PG15_BIN=/absolute/path/to/postgresql15/bin
pnpm test:backup:integration
```

该命令先构建数据库运行模块，再分别以迁移 75、76、77 前缀和当前完整目录运行真实 PG15 备份与 full restore。它还验证并发备份被拒绝、失败后释放锁，以及进程被强制终止后可以重新备份。普通归档、校验和保留策略用例随 `pnpm test:workflow` 执行。测试通过不等于生产演练通过。

## Mac 恢复后重新登录

在 Mac 核对工具、PG15 路径和证据目录。`backup_set` 指向获准的备份副本，`evidence_file` 取支持硬链接的私有目录中的新路径。重名会失败并保留原件。在仓库根目录执行。

```sh
CUSTOMER_AGENT_RESTORE_EVIDENCE_FILE="${evidence_file:?}" \
CUSTOMER_AGENT_BACKUP_KEEP_SCRATCH_FOR_REVIEW=0 \
  scripts/ops/customer-agent-restore-drill.sh "${backup_set:?}" --isolate-mac-logins
```

可用默认临时目录。若缩短私有子目录名后套接字路径仍超过 103 字节，工具报 `SCRATCH_INVALID`。为本次运行指定更短的私有 `TMPDIR`，用新回执路径重试。

核对命令成功、`scratchCleaned` 为 `true`，且 `status`、`verifierStatus`、`metadataAndObjectFidelity` 和 `loginIsolation.status` 均为 `PASS`。按[登录隔离规则](reference-backup-and-restore.md#mac-恢复副本的登录状态)对照备份时的登录状态核验两项计数。旧工具、普通演练或缺少 `loginIsolation` 均无法证明已隔离。

演练后自动清理临时库，不启动应用。应用交接另在隔离环境验证旧登录失效、独立账号重新登录、原授权范围、原文复制与退出。禁止为测试撤销源库会话。

## 受控备份

以可读取既有 stack profile、Unix socket 和对象目录的服务用户执行。不要使用 root 运行临时 PostgreSQL。以下是配置示例，路径须指向已核对的现有部署和受控备份目录。

```sh
export CUSTOMER_AGENT_STACK_ROOT=/srv/customer-agent/stack
export CUSTOMER_AGENT_BACKUP_ROOT=/srv/customer-agent/catalog-backups
export CUSTOMER_AGENT_PG15_BIN=/usr/lib/postgresql/15/bin
export CUSTOMER_AGENT_BACKUP_KEEP=14
export CUSTOMER_AGENT_BACKUP_COPY_TO=/mnt/c/customer-agent-backups
export CUSTOMER_AGENT_BACKUP_COPY_SCOPE=same-host
/srv/customer-agent/current/scripts/ops/customer-agent-backup.sh
```

如需保留本地和副本中的所有已有备份集，在同样配置下运行 `customer-agent-backup.sh --preserve-existing`。该选项仍创建和校验新备份与副本，但不执行旧备份清理。未知参数会以退出码 2 被拒绝，不触发备份故障告警。无此选项的既有定时任务仍按配置的保留数量清理，清理前须具备相应授权。

没有副本时退出 3，仍会保留完整本地备份集。不要为得到退出 0 将同机目录标成 `offsite`。副本不可写或校验失败时退出 1，历史备份不被修剪。

本地集与副本的清单摘要不一致时，备份失败且不修剪历史集。如果不一致是在两个新目录命名后发现，这两个目录可能保留；不要将它们当作一对成功备份，也不要自动删除，应先核查。

默认产品版本取工具所在发布目录的 `VERSION`。Git SHA 优先取 `CUSTOMER_AGENT_BACKUP_GIT_SHA`，其次取版本匹配的 `apps/desktop/build/build-identity.json`；两者都没有时记录为 null，不执行 `git rev-parse`。正式备份应核对并记录实际应用 SHA。使用独立审查工具对既有生产备份时，必须显式填写经过核对的 `CUSTOMER_AGENT_BACKUP_PRODUCT_VERSION` 与 `CUSTOMER_AGENT_BACKUP_GIT_SHA`，避免把工具候选版本误记为生产应用版本。工具指纹单独记录。

## 校验和恢复

从备份日志取得本次完整备份集路径，不猜最新文件名。以下变量代表实际生成的目录。

```sh
backup_set=/absolute/path/to/catalog-backups/backup-sets/actual-backup-id
node scripts/ops/backup-set.mjs verify "$backup_set"
CUSTOMER_AGENT_RESTORE_EVIDENCE_FILE=/controlled/path/restore-evidence.json   scripts/ops/customer-agent-restore-drill.sh "$backup_set"
```

恢复在临时集群的独立 Unix socket 上，以原库名重建数据库并恢复库级权限。恢复结束后默认停止并清理这个集群。只有诊断需要时才设置 `CUSTOMER_AGENT_BACKUP_KEEP_SCRATCH_FOR_REVIEW=1`，随后按证据中的精确路径核查并清理。

核对证据中的 `status`、`verifierStatus`、迁移数、对象数、receipt 数、RPO、恢复耗时和 `scratchCleaned`。必须读取实际证据，不只看 shell 退出码。角色口令与服务环境配置另行恢复，应用启动、登录、查询、权限撤销和对象消费应继续在隔离环境验收。

候选发布需要检查候选启动和回退兼容。传入已构建的候选，以及当前部署的回退 release。

```sh
CUSTOMER_AGENT_RESTORE_EVIDENCE_FILE=/controlled/path/candidate-restore-evidence.json \
  scripts/ops/customer-agent-restore-drill.sh "$backup_set" \
  --candidate-release /controlled/path/releases/<candidate-sha> \
  --rollback-release /controlled/path/releases/<current-sha>
```

这次运行先从候选的 clean tracked `HEAD` 在临时目录重新编译数据库模块，逐文件比对候选自带的 `dist` 后才导入它。编译器来自执行恢复工具自身的 release，不从被检查的候选目录取可执行文件。随后在临时 PG15 中验证备份恢复的数据库、角色、ACL、对象和原迁移前缀，再应用追加迁移并运行候选 verifier。证据同时记录 `restoredMigrationCount`、最终 `migrationCount`、`appliedMigrationIds`、候选版本、源 verifier 和候选 verifier。候选目录名必须等于 release 的 Git `HEAD`，tracked 文件保持干净；构建产物可被 Git 忽略，但出现 symlink、额外文件或重建差异都会 fail-closed。该命令不连接生产服务，也不修改源备份。

指定 `--rollback-release` 时，每次提交迁移后都会用回退版本读取账本并执行其数据库 verifier。`unified` 候选迁移完成后，探针用候选的实际用途池加载 Query runtime，要求初始化和 readiness 均成功。相同迁移目录的代码发布也执行所选模式的探针及回退检查。

候选采用 `intake-compat` 时，在恢复预演中增加 `--candidate-stack-root /controlled/path/stack`。工具从候选的 stack 配置和 API parser 解析实际模式、三池用途和目标，写入 v2 证据。该模式通过共享 intake 目录读取器检查当前发布门禁，探针范围为 `candidate-intake-catalog-readonly-gates`。上线流程会核对配置摘要及重启后的模式头。先完成正常 HTTP 的登录、资格、SOP、分页和媒体消费验证，再按对应发布门推进。

结果写入 `deploymentChecks`，绑定候选与回退 SHA、当前内容指针、来源门禁和范围指纹，以及每个迁移前缀的结果。候选 API 及六个 workspace 运行依赖会从已提交源码独立重建，完整产物摘要随证据保存。Node 的实际 workspace 依赖解析必须指向对应的已验证产物。编译配置和依赖锁需要与执行工具对应。`unified` 的投影缺失、intake 发布门禁失败和回退版本不兼容都会使预检失败，数据库恢复及 verifier 的独立结果仍保留。此检查覆盖只读初始化，业务查询、登录及复制继续使用对应验收入口。

## v3 配置与独立控制器预检

恢复预演同时提供 `--controller-release <immutable-controller-release>`、`--candidate-stack-root <stack-root>`，完整配置切换还提供 `--candidate-api-env <private-candidate-env>`。显式候选配置由单次私有文件读取生成环境与摘要，预演与发布消费同一字节绑定。源配置另绑定回退应用及原文件全文摘要。

控制器通过 `verifyAppliedDatabaseMigrations` 在一个 repeatable-read 只读事务中验证实际完整账本、出处与对应物理 schema。实际计数可以是其目录中的已知非空前缀。原完整目录 verifier 继续要求全部迁移完成。恢复预演从备份实际前缀开始，每提交一个新增段就重新证明物理前缀，回退应用须已具备自身完整迁移目录所需的 schema，再以其实际 `startApi` 在强制只读的临时端口执行 health、ready 与协议能力检查。候选仍执行完整迁移及所选查询模式初始化。

v3 的 `deploymentChecks` 固定源与目标迁移数、两应用构建、原及候选配置、控制器启动绑定、内容指纹和逐前缀结果。独立应用的 workspace 依赖按实际 package 图确定，第三方依赖、锁定完整性和重建产物继续逐项校验。历史 release 可以缺少其自身未声明的后来 workspace 包。

只读就绪与解码检查具有各自范围。正常 FAQ/SOP 发布、查询、复制许可、媒体、撤权、资源停用以及尚未完成任务的 worker 接管须由对应实际 HTTP/PG 回归验收。旧 `3519d486` 在新 SOP 发布后的混合消费存在实测反例，health/ready 成功不能关闭该缺口。

## 迁移旧定时任务

脚本与 `backup-set.mjs`、编译后的数据库模块必须来自同一候选。新版 service 从 `current/scripts/ops/` 运行；仅复制 shell 到旧 `/srv/customer-agent/scripts/` 会缺少模块。核对 Node.js 24、PG15 路径、EnvironmentFile 和 `ReadWritePaths`，再按已批准发布流程安装单元并执行一次完整演练。

旧 `nightly/` dump 与部署回滚目录不受新保留策略管理，不因启用新脚本而删除。真实异地目的地、加密和保管责任须在正式容灾验收中明确。
