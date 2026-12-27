# 备份与恢复演练

本仓备份入口生成数据库和已归档对象的备份集。旧版单文件 dump 不满足当前恢复合同。脚本的候选实现不代表杭州定时任务已更新；线上状态必须以实际部署记录和演练证据为准。

## 当前备份合同

| 文件 | 职责 |
| --- | --- |
| `scripts/ops/customer-agent-backup.sh` | 调用备份集实现，失败沿用既有告警入口 |
| `scripts/ops/backup-set.mjs` | 数据库快照、对象清单、校验和、原子发布、副本、保留策略与隔离恢复 |
| `scripts/ops/customer-agent-backup.service` | 从 `current` 对应版本运行入口，避免脚本与模块版本分离 |
| `scripts/ops/customer-agent-backup.timer` | 每日 03:20，漏跑后补执行 |
| `scripts/ops/customer-agent-restore-drill.sh` | 将备份集还原到独立临时 PG15 集群并执行完整迁移后验 |

配置与运行命令见[验证备份集](how-to-verify-backup-set.md)。连接与对象目录从既有 `profile.json` 读取。定时单元通过 `--bind-running-release` 绑定运行中的生产 API。清单记录实际版本和完整 Git 提交，数据库快照账本须匹配该提交的完整迁移目录。生成备份时若进程、发布指针或账本发生错配，备份在发布目录可见前失败。

每个备份集包含 full custom dump、无角色密码的角色定义、对象归档、manifest 和其 SHA-256。数据库元数据与 `pg_dump` 使用同一导出快照，角色目录在 dump 前后另行核对稳定。manifest 记录迁移序列与哈希、角色、owner、ACL 指纹、对象引用、receipt、未引用文件、应用版本与 Git SHA、工具指纹和各阶段时间。

对象归档保留未引用文件，不把它们认定为垃圾。校验会拒绝缺失对象、摘要不符、无效 receipt、路径穿越和符号链接。SQL dump 保留 schema、owner 和 ACL；恢复不以新建 canonical schema 或 data-only 替代 full restore。

对象归档只包含对象根目录下的 `objects/` 和 `batches/`，不包含写入中的 `tmp/` 文件。备份先枚举 receipt 文件名，再枚举对象文件名。manifest 和归档共用这份经过校验的文件清单。各自目录枚举后发布的文件留待后续备份。归档缺少清单中的文件，或文件大小、摘要与清单不符时，本次备份失败。数据库 dump 可能保留未完成的对象预留记录；演练通过不证明该记录对应的临时文件已备份或上传可恢复。未知预留和文件不得仅因没有对象记录就自动清理。

角色密码、服务凭据、环境配置及栈目录中的账号口令文件不进入备份集。灾难恢复需要另行取得受控配置与凭据，并按适用授权保护和核验所需账号文件。备份和恢复证据只输出元数据，不输出业务正文或密钥；备份本身含真实数据，应存于受控目录。

数据库快照导出和对象归档不是同一事务。备份后的新写入、已运行的数据库会话、文件句柄和独立任务不会因备份锁自动停止。需要跨数据库、对象和账号文件恢复一致性时，须先验证相关写入已受控并持续保持，再验证实际备份与恢复。一次在途数量为零或本演练 `PASS` 都不能单独证明持续停写。

## 发布、副本与保留策略

备份先写 `.partial`，校验完成后原子改名。指定副本时，副本也必须校验成功，随后才允许清理历史。没有副本或副本失败时不修剪本地历史。只清理同数据库、已验证且超过保留份数的备份集；损坏、未知和旧版 `nightly/*.dump` 文件保留。

保留份数只计算已验证且属于目标数据库的备份。较新的损坏目录不占名额，当前备份即使不在最新保留份数内也保留。

同一数据库与备份根目录通过 PostgreSQL 会话级 advisory lock 串行执行。锁覆盖创建、校验、副本和保留清理，连接结束后释放。进程异常退出或主机重启不遗留文件锁。数据库不可连接时不创建暂存备份。

| 退出码 | 含义 |
| --- | --- |
| 0 | 完整备份集与声明为异地的副本已校验 |
| 3 | 完整备份集成功，但没有副本或副本只在同一主机 |
| 1 | 备份、校验、副本或恢复失败 |

`CUSTOMER_AGENT_BACKUP_COPY_SCOPE=offsite` 是操作者对故障域的声明，工具不能仅由路径证明异地。WSL 的 `/mnt/c` 与源库在同一 Windows 主机，必须使用默认 `same-host`，退出 3。`SuccessExitStatus=0 3` 允许定时任务成功记录降级，但不能把同机副本描述为异地容灾。

## 恢复验收边界

恢复在独立 PG15 临时目录和 Unix socket 中执行。先还原角色，再按源 owner 建空库，完整 `pg_restore`，提取并核验对象，比较账本、角色、owner、对象与 receipt，并运行对应迁移前缀的完整 verifier。它不会连接生产库执行恢复或改动生产服务。

PG15 会在重新解析 CHECK 时展开两处已知 AND 括号。verifier 只规范化这两条完整且等价的 manifest 行；不同边界、未验证状态、缺失约束及其他对象漂移仍失败。

证据包含备份快照时刻、RPO、恢复耗时、verifier 结果和清理状态。RPO 从 `snapshotAt` 计算，恢复耗时只覆盖此脚本。通过不代表恢复后 API、身份服务、客户端或异地故障演练已通过，也不自动认证业务 RTO。应用恢复验收需另有实际结果。

### Mac 恢复副本的登录状态

默认恢复保留快照中的身份记录。会话可能仍在有效期内，已完成身份验证的登录请求也可能仍能换取会话。仅撤销已有会话会遗漏未完成的登录。不要将普通演练的临时库直接交给应用。

在 Mac 上单独验证恢复后需要重新登录时，使用[登录隔离演练](how-to-verify-backup-set.md#mac-恢复后重新登录)。`--isolate-mac-logins` 只处理本次新建且通过原样核验的 PG15 临时副本，不能与候选发布、回退或部署预演混用。它不作用于备份集、源库、普通启动或重启。

工具在同一事务内让 `pending`、`exchanging`、`ready` 三类登录请求进入 `expired` 并解除请求上的绑定，撤销所有尚无撤销时间的产品会话。保留已结束的登录请求、原撤销时间、账号绑定和授权。回执 `loginIsolation.expiredRequests` 和 `revokedSessions` 是实际更新的行数，包含已超过有效时间但仍处于相应状态的行。事务失败时不出具通过结论。恢复核验的保真结论以隔离前为准。

该模式只在演练成功且回执写入成功后才允许交接保留的临时库。写入失败时工具尝试停止并清理该集群。若停库失败，工具保留现场并返回失败，需核实集群和目录后再处理。

登录隔离不恢复口令文件、不续期或授予任何权限，也不清除其他客户端的本地文件。旧客户端、离线数据和目标用户目录仍需按各自的恢复要求处理。

## 历史记录说明

以下记录对应 2026-10-24 至 2026-10-27 的旧版单文件备份和旧判定。保留当时输出用于追溯，不能据此认定新版备份集已部署或已完成真实恢复。

## 杭州机器上的实际安装（2026-10-24 已执行）

备份根没有放在 `/srv/customer-agent/backups`：那个目录是 `root:root 0750`，被部署回滚产物占用，`customer-agent` 连进入都不行。改用独立目录，既有权限一位未动。

```text
/srv/customer-agent/catalog-backups/             customer-agent 0750
  nightly/                                       每日 dump，保留 14 份
  offsite/                                       副本（同一台机器的另一目录，暂代异地）

/srv/customer-agent/scripts/customer-agent-backup.sh          root 0755
/srv/customer-agent/scripts/customer-agent-restore-drill.sh    root 0755
/etc/systemd/system/customer-agent-backup.service             root 0644
/etc/systemd/system/customer-agent-backup.timer               root 0644
/etc/systemd/system/customer-agent-backup.service.d/offsite.conf
```

drop-in 的内容：

```ini
[Service]
Environment=CUSTOMER_AGENT_BACKUP_ROOT=/srv/customer-agent/catalog-backups
Environment=CUSTOMER_AGENT_BACKUP_COPY_TO=/srv/customer-agent/catalog-backups/offsite
ReadWritePaths=/srv/customer-agent/catalog-backups
```

`ReadWritePaths` 必须显式加上：单元文件里的 `ProtectSystem=strict` 让整个 `/srv` 只读，先前的写入路径指向旧目录，`pg_dump` 会以 `Read-only file system` 失败。这一条是首次 `systemctl start` 的 journal 才暴露的。

`Customer-agent` 读 `/srv/customer-agent/stack`（socket 与 `content.env`）由单元里的 `ReadOnlyPaths` 提供，不需要额外权限。

### 首次真实运行

```text
2026-10-23T17:37:29Z dump start database=customer_agent_formal target=.../nightly/customer_agent_formal-20261023T173729Z-001.dump
2026-10-23T17:37:30Z dump done bytes=7355299
2026-10-23T17:37:30Z retention keep=14 total_before=1 removed=0
2026-10-23T17:37:30Z offsite copy done destination=.../offsite
Result=success  ExecMainStatus=0
```

timer 已 enable，下一次 03:23（`OnCalendar` 03:20 + `RandomizedDelaySec`）。

### 第一次演练失败，以及它带出的问题

第一次失败在 `commit_tickets` 的 3 行孤儿（已按授权清理，导出留档）。清理后演练前进到下一处：
`entitlement_contexts` / `entitlement_scopes` / `grant_history` / `publications` / `quality_*` /
`release_lineage` / `intake_organization.*` 共 15 条外键同样被标为 `convalidated = true`
却存在孤儿行，约 117 行。

这里选择不删数据，而是把 15 条约束改成 `NOT VALID`（迁移 `0065`），理由是那些行是审计证据。
取证、根因与三个方案的取舍见[恢复完整性发现](reports/2026-10-24-restore-integrity-finding.md)。

第一次失败现场（`commit_tickets`，5 行中 3 行孤儿）：

```text
ready before drill: 200
pg_restore: error: could not execute query: ERROR: insert or update on table "commit_tickets"
  violates foreign key constraint "commit_tickets_actor_id_action_operation_id_fkey"
  DETAIL: Key (actor_id, action, operation_id)=(hz-publisher, publish, hz-publish-upl00001)
  is not present in table "write_attempts".
FAIL pg_restore reported an error
```

### 第二次演练：通过

`0065` 部署后（生产账本 64 → 65），同一份脚本第一次打印 `DRILL PASSED`：

```text
PASS dump replayed into an empty database
ledger live='65 0065_legacy_orphan_fk_not_valid' restored='65 0065_legacy_orphan_fk_not_valid'
table count live=121 restored=121
grant rows live=42 restored=42
ready after drill: 200
DRILL PASSED dump=customer_agent_formal-20261023T184219Z-001.dump
```

要点是**备份自身没有变过**。dump 一直能写；不能还原的原因始终是数据违反了数据库自称成立的约束。

## 历史演练脚本的判定（旧版）

`customer-agent-restore-drill.sh` 创建 `customer_agent_restore_drill` 临时库，还原，比对，然后删库。比对四项：

1. 还原无错误；
2. 迁移账本 `count(*)` 与 `max(migration_id)` 与生产一致；
3. `information_schema.tables` 计数一致；
4. `content_intake.grants` 行数一致 —— 这一项最能暴露「schema 回来了但数据没回来」。

结束时 `trap` 删库；`CUSTOMER_AGENT_DRILL_KEEP=1` 会保留临时库供人工查看。

`/ready` 检查的做法是**比对演练前后**，而不是假定 200。这样在纯集群上（没有 API）也能跑，同时仍能抓出「演练把生产弄坏了」。生产上演练前应已是 200。

## 历史版本已验证与未验证

已在 macOS 上用真实 PostgreSQL 15 集群跑通（一次性集群，64 迁移、121 表、1 条造出来的授权行）：

- 无异地配置 → 退出 3；
- 有异地配置 → 退出 0；
- `KEEP=3` 连续 6 次 → 保留 3 份，最旧的被删；
- 同一秒两次 → `-001`、`-002` 并存；
- 演练 → `DRILL PASSED`，账本 `64 0064_roster_query_requires_reader` 两侧一致，表 121 对 121，授权行 1 对 1；
- 故意损坏的 dump → `FAIL`，退出 1，临时库被清掉。

已在杭州生产机验证：

- timer 已 enable 并按计划运行；
- 备份 `Result=success / ExecMainStatus=0`，dump 约 7.36 MB，副本已写出；
- 第一次演练**失败**，原因是生产库自身的孤儿行（见上一节），临时库已被 `trap` 清理干净（`pg_database` 查不到 `customer_agent_restore_drill`）；
- 每次演练前后 `/ready` 都是 200，演练没有扰动线上服务；
- `0065` 部署后演练**通过**：账本 65 两侧一致、表 121 对 121、授权行 42 对 42、`DRILL PASSED`。

**未验证：**

- 异地副本仍是同一台机器的另一个目录，与源盘共命运；真异地（另一块盘或另一台机器）没做。
- 还原后的库没有跑迁移 verifier，也没有让应用对着它启动。
- 保留策略的 14 天滚动只在本地用 `KEEP=3` 演练过，没有在生产上等满 14 天。
- 备份文件没有加密，也没有校验和清单；能否还原完全依赖 `pg_restore` 读得动。

## 相关

- [在杭州机器上运行后端](how-to-run-backend-on-hangzhou.md)
- [职位名单权限模型](reference-job-roster-permission-model.md)
