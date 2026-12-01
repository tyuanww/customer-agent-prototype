# 资料页与设置页

资料导入工作台分别管理服务端内容和业务权限。内容库挂载 `IntakeLibrary`，资料审核挂载 `IntakeManagement`，设置挂载 `IntakePermissions`。页面可见不代表已经取得写入或发布资格。

## 页面

| 侧栏页签 | 职责 | 数据归属 |
| --- | --- | --- |
| 工作台 | 查看当前待审核批次的状态和下一步，点击「查看详情」进入该批次 | 与资料审核复用同一管理视图，仅显示当前已读取且有权查看的待审核批次 |
| 内容库 | 查阅当前服务端正式话术 | 当前发布目录；不提供本机草稿或知识库编辑 |
| SOP | 说明工作台 SOP 状态，提供当前可用的查询路径 | 现有 `dashboard:workbench-mode` 只读投影确认 Query 是否启用「手动找流程」。工作台不办理流程 |
| 资料审核 | 上传、核对来源、逐条审核并发布整批资料 | 既有服务端候选和正式发布事务 |
| 设置 | 「权限」汇总、查看和撤销具体授权；「账号」管理登录账号 | 服务端身份与授权，建账号不产生业务权限 |

`INTAKE_DESTINATION_ROWS` 定义目的地，`intakeSidebarItems` 按岗位与设置资格过滤导航；`intakeRowVisible` 保留各页面的访问边界。原 `content` 目的地及其本机草稿页已删除。

Node.js 24 可直接核对导航定义：

```sh
node --input-type=module -e 'import { INTAKE_DESTINATION_ROWS as rows } from "./apps/desktop/src/renderer/features/dashboard/intake-destination-rows.ts"; console.log(rows.map(({ id, label }) => ({ id, label })))'
```

资料审核独立核对查看和上传权限。查看批次使用 `content-manage`。上传资料使用 `import`，来源列表只显示有权维护且支持当前导入流程的来源。只获得上传权限时，校验通过后由有该来源查看权限的人在「资料批次」继续处理。

「刷新资料权限」重新读取当前权限。首个授权发现请求明确返回 `403 / SCOPE_DENIED` 时，工作台和资料审核显示缺少权限，并不读取批次。会话失效、权限读取失败和读取途中失效均不当作已确认缺少权限。批次刷新或翻页失败时，页面保留错误并提供「重新读取第一页批次」。

左下角账号入口显示当前账号信息，并提供退出登录。Main 撤销会话后同步工作台和查询窗口；远端退出未确认时，界面保留相应提示。

内容库没有本机草稿页签，已发布内容按当前业务授权读取。设置里的权限时间仍用本机可读时间和 UTC 偏移。

设置内用「权限」「账号」两个页签；成员详情逐条显示实际授权。新建账号收集姓名、登录名、密码、岗位。岗位只有下面两种，默认「客服」。

设置导航不是岗位的附属开关。Main 从服务端 `/v1/access/settings` 读取一个 `DashboardSettingsView`。该投影只含 `grants`、`accounts` 两个独立开关，以及 `accessRevision`、`expiresAt` 和稳定的拒绝原因。权限资格为 `open` 时显示并允许「权限」，账号资格为 `open` 时显示并允许「账号」。只有恢复说明的 `closed` 授权仍保留数据模型中的文案，但不能单独让设置入口出现。仅审核管理员可管理账号却不能新增授权，仅查询管理员两个能力都关闭。`PageUseReader` 在 revision 前进时丢弃已加载的成员与授权列表，并在 `expiresAt` 到达后先关闭本机入口再重新读取。这个投影只决定窗口和按钮是否可见；每条授权、账号写命令仍由 API 和 PostgreSQL 在命令时重新检查当前会话、事实、来源、期限和父授权。

坐席管理采用请求时授权。服务端 `seat_administration_allowed` 返回 `true` 时，命令完成授权线性化。管理员资格在此后撤销，不取消已经受理的命令；撤销提交之后才开始的新命令必须失败。Main 的 `settings.accounts` 只控制窗口入口，API 的资格检查才是授权边界。

提交时授权没有采用。它要求每次数据库写入前重新校验资格，并用共享锁或两阶段状态覆盖口令文件，但 PostgreSQL 事务不能原子包含文件系统。只有产品要求“撤销必须中止在途命令”时才重新打开该设计；当前不以它作为发布门。

## 岗位

| 岗位 | 动作 |
| --- | --- |
| 客服 | `query` |
| 客服主管 | `content-manage`、`import`、`source-confirm`、`publish` |

不包含 `rollback`、`candidate-cancel`、`review`。页面不能新增、改名或删除岗位。未知岗位返回 `unknown-post`。新建坐席不会因为选了岗位就拿到这些动作，对照见[坐席岗位和角色上限](reports/2026-10-27-seat-post-role-ceiling.md)。

纯函数在 `apps/desktop/src/shared/intake-post-actions.ts`：`INTAKE_POSTS`、`DEFAULT_INTAKE_POST`、`actionsForIntakePost`、`intakePostForActions`、`intakePostsCoveredBy`、`intakePostStatusForGrants`。

## 首批 FAQ 权限配置

在「权限」的「授权配置」中，选定登记为 FAQ 工作簿或 FAQ CSV 的来源，且当前签发人对该来源同时持有该来源的 `import` 和 `source-confirm` 业务权限及分配资格，才显示「首批 FAQ」。这个任务预设只生成两项业务授权，对应界面的「上传资料、确认来源」。Main 根据预设生成固定动作、人员和来源范围，预览由服务端核验。显式确认保存时，现有授权事务重新校验签发与接收资格。

来源选项、确认预览和单来源授权明细共用同一个范围标签。冻结来源合同没有来源名称，界面显示内容域、登记模板类型和根据来源登记标识计算的稳定短参照。同店、同域、同模板的多个来源也能区分。复核时可与该来源登记标识的 SHA-256 前 12 位十六进制值核对，界面大小写不影响核对。

## 坐席命令

通道是 `dashboard:seats-command`。远程工作台和显式 FAQ 合成工作台可使用。Main 检查窗口、会话和当前 `settings.accounts`，服务端通过 `content_intake.seat_administration_allowed(actorId)` 复核。账号能力来自 `GET /v1/intake/seats/administration` 的 `{ canManage: boolean }`。Renderer 只提交表中的字段。

| `action` | 字段 | 成功回复 |
| --- | --- | --- |
| `list` | 无 | `{ ok: true, action: "list", seats }` |
| `create` | `displayName`、`username`、`password`、`post` | `{ ok: true, action: "create", seat }` |
| `reset` | `username`、`password` | `{ ok: true, action: "reset", username }` |
| `recover-reset` | `username` | `{ ok: true, action: "reset", username }` |
| `disable` | `username` | `{ ok: true, action: "disable", username }` |

列表和创建回执共用 `displayName`、`username`、`post`、`enabled`。列表另返回 `credentialStatus`，界面分别显示「已设置」「未设置」「暂无法确认」。密码状态与「使用中」「已停用」分别展示。停用账号可以保留已设置的密码。`apps/desktop/src/shared/seat-account-intent.ts` 维护意图、回复和账号投影类型。意图检查验证字段形状及岗位，登录名正则由 API 校验。

登录名必须匹配 `^[A-Za-z0-9_-]{1,64}$`，姓名为 1 至 256 字且不含控制字符。API 创建及重设接受 8 至 256 个字符的口令，前后空白原样保留；桌面登录保留旧账号的 1 至 7 字符口令兼容，并接受到 256 字符，不裁剪口令。绑定 ID 是 `synthetic_seat_` 加登录名。停用只把人员标成不可用，不删除。

Main 验证列表和创建、重置回执的形状，把服务端的可操作拒绝映射为岗位、登录名、重名、权限或口令文件错误。

Electron 主进程把意图交给产品 API 的账号路由（`GET /v1/intake/seats/administration`、`GET /v1/intake/seats/status`、`GET`/`POST /v1/intake/seats`、`POST /v1/intake/seats/:username/password`、`GET /v1/intake/seats/:username/password/receipt`、`DELETE /v1/intake/seats/:username`）。旧列表 `GET /v1/intake/seats` 继续返回四个账号字段。Main 只在状态路由返回 Fastify 的未注册路由 404 时回读旧列表，并为每行显示「暂无法确认」。身份行由迁移 `0068` 引入的 `SECURITY DEFINER` 函数 `backend_identity.create_seat`、`list_seats`、`disable_seat` 管理。它们由集群所有者持有，`EXECUTE` 只授给 `intake_business`。

状态路由通过现有账号管理门禁，先按已配置租户和应用读取坐席，再读取一次口令文件快照。登录名与绑定 ID 唯一对应且条目满足登录读取格式时为 `configured`。可用快照中既没有对应登录名也没有其绑定时为 `not-configured`。文件缺失、不可读、结构损坏或没有可用条目时为 `unavailable`。有关条目冲突、绑定不符或格式无效时，该坐席同样为 `unavailable`。回复只包含账号字段和枚举状态。

迁移 `0078` 将建席与业务授权分开。创建和登录只建立身份、岗位及其事实，不签发或恢复业务授权，也不要求存在已发布或可分配来源。管理员需另行人工授予查询权限。迁移不修改已有授权；已有自动授权需要按实际业务情况另行审查。

迁移 `0089` 将初始 `app_users` 姓名投影和绑定、主体、岗位、事实放在同一个创建事务中，保持 256 字姓名合同。它按既有坐席与同租户绑定回填历史缺失姓名；已有角色及停用状态保持不变，不产生业务授权，也不扩大 `set_operator_display_name` 的调用角色。

每次确认账号写入都由 Main 分配独立命令标识。控制面只对该标识、动作和登录名计算持久摘要，口令只在执行期间的内存和受控 HTTP 请求中使用。同一会话对同一账号重复提交相同操作时共享等待，其他提交会被阻止。未知结果在重启后仍阻止该账号的新写入。没有账号目标的旧未知记录仍保守阻止新的账号写入。

重置结果未知时，弹窗清空密码。管理员可在原账号的重置弹窗选择「核对上次重置」。Main 只查询当前管理员在该登录名下记录的未知重置。核对使用控制面的 `recoveryDeadline`，默认在受理后约 24 小时。窗口内重新登录同一管理员仍可核对，读取期间切换会话或失去账号管理权限会使结果失效。回复确认后，弹窗关闭，账号列表刷新并显示「上次重置已确认」。缺少精确证明、旧服务没有此路由或已过截止时间时，未知记录继续阻止新写入。

Main 在重置 POST 和回执 GET 使用 `x-seat-reset-operation` 传递原操作的 UUID v4。旧客户端可以省略 POST 的头字段，POST 的请求体和成功回复沿用原合同。回执 GET 使用账号管理门禁，并按 API 配置的租户和应用查找账号。该读取只返回 `{ status: "confirmed" }` 或 `{ status: "unknown" }`，不会重发 POST。服务端仅在当前口令行满足登录格式、登录名和绑定 ID 都唯一、且行内回执匹配时返回 `confirmed`。

回执是服务端对管理员 ID 和操作 ID 组成的 JSON 二元组计算的 SHA-256 摘要。口令哈希和该回执在同一次原子替换中写入私有口令文件。其他账号的写入保留该回执。同账号的后续写入可替换或清除它，旧版本写入也可能移除它。GET 回复只投影状态。

一般的创建、重设、停用拒绝在当前弹窗中显示并保留输入。登录窗内容超出当前可用高度时可滚动，错误提示不会让登录按钮永久落在不可达区域。

口令只以 salt 和 scrypt 哈希写入服务端 `CUSTOMER_AGENT_STACK_ROOT` 下的 `password-accounts.json`，由身份服务的 `/password` 每次重读，所以写入立即生效。明文密码不进页面、不进数据库、不进 git。

数据库身份先提交，随后写入口令文件。创建请求收到 `SEAT_PASSWORD_NOT_WRITTEN` 的明确回执时，Main 用已确认创建命令的登录名通知工作台。新建弹窗清空已输入的密码，显示「账号已创建，密码未能确认写入」和「立即重置密码」。点击后在同一弹窗为该登录名输入新密码。确认重置成功后关闭弹窗并刷新列表。密码状态是当前文件快照，未知重置的围栏继续保留。

同一口令文件的写入由相邻的 `.lock` 目录跨进程串行。创建和重置先异步计算 scrypt 哈希，再在短临界区内读取、修改、同步临时文件并原子替换账号文件。锁等待使用异步定时器，不阻塞 API 事件循环，10 秒后失败。锁目录记录随机持有者令牌和进程 ID；持有进程仍存活时，即使目录时间很旧也不能抢锁。持有进程已退出时可以立即回收。无法读到持有者的锁目录超过 30 秒后才回收。释放时先复核令牌仍属于自己，再删除锁。两个管理员并发写入时，后完成的一方会读到前一方提交的完整文件，不会用旧快照覆盖它。

进程在锁内崩溃时，旧账号文件保持完整。下一次写入会识别已退出的持有者并回收锁，同时删除同一目标留下的临时文件。若崩溃发生在临时文件同步后、rename 前，旧文件生效；若发生在 rename 后、锁清理前，新文件已经完整生效。macOS 和 Unix 在 rename 后同步父目录；Windows 的断电后目录持久性未被本验证证明。PostgreSQL 与文件系统无法组成同一事务，所以创建在数据库提交后、口令写入前崩溃会留下可由账号列表识别的身份记录，重置口令完成恢复。

三个命令的完成边界分别如下。新建账号在身份提交且口令文件写入成功后完成；口令写入失败时保留身份，由重置口令恢复。重置密码在口令文件原子替换后完成，数据库只读取并确认账号存在。停用在数据库绑定被标记为停用后完成，口令条目保留，登录准入拒绝已停用绑定。

网络延迟不改变服务端语义。资格查询在撤销提交前返回 `true` 时，已经受理的命令可以在撤销后完成。资格查询在撤销提交后执行时返回 `SEAT_FORBIDDEN`。API 回复丢失或超时会使操作结果未知。带操作头的重置在原子替换前明确失败时返回 `SEAT_RESET_NOT_WRITTEN`，允许重新提交。替换之后的同步或锁清理失败返回 `SEAT_RESET_RESULT_UNKNOWN`，由回执查询确认。新版桌面对旧服务的 `SEAT_PASSWORD_NOT_WRITTEN` 重置回复也会保持未知。旧客户端和创建账号仍沿用原有 500 回复。停用操作具有幂等性。

旧路径（桌面 `spawn` `scripts/synthetic-stack/seat-account-runtime.ts` 并以 `stack_owner` 连 `customer_agent_synthetic`）已删除：那个脚本不在安装包内，那个 socket 也不在坐席的机器上，所以按钮在打包版里从未成功过。

`127.0.0.1:43101` 的 `POST /password` 每次调用 `reloadPasswordAccounts`。口令文件读失败返回 503，错误是 `accounts_unavailable`。固定名单里的用户名仍按 `SYNTHETIC_IDENTITIES` 核验。名单之外，只有口令文件里的 `bindingId` 正好是 `synthetic_seat_<登录名>`、且数据库里该绑定 `enabled = true`，才发登录码。停用后同一口令被拒。`POST /exchange` 对固定名单照旧；对坐席绑定再查一次 `enabled`，所以停用发生在发码之后也不能换票。

浏览器地址带 `preview=intake` 且主机是 `127.0.0.1` 或 `localhost` 时，坐席列表、新建、重置、停用只改这块页面的内存，不写口令文件，也不写数据库。

## 窗口

工作台标准窗约 1180×760，最小 980×680，见 `DASHBOARD_WINDOW_CHROME`。低于这个最小窗时仍是同一套桌面侧栏，不改成手机导航。侧栏分组字是 11px。

## SOP 归一化来源

正式 v12 来源的工作簿使用「场景目录」「执行任务」「判断分支」「客户话术」「知识与案例」「资源与图片」。精确标题、列序及结构指纹由 [SOP_TASK_HEADERS](../packages/content-intake/src/sop-task-workbook.ts) 定义。资源图片可来自 WPS `DISPIMG`。解析器只读取包内 PNG、JPEG 或 GIF，工作表、行、列或容量不符合约定时整次失败。

正式受管配置默认关闭手动入口。精确 v12 配置可启用查询窗的「手动找流程」，工作台 SOP 页显示操作入口。正式资料仍需业务负责人确认严重性顺序、D/E 节点语义和查询许可，并通过现有资料发布与坐席授权。工作台资料审核尚未装配 v12 图候选的完整人工质量流程。 [启用与验收](how-to-verify-sop-continuation.md#受管正式配置和资料验收)

## 相关

- 原本机草稿操作文档只保留为已撤功能历史。
- [如何导入正式资料和管理设置](how-to-operate-intake-pages.md)
- [为什么岗位和登录是分开的](explanation-intake-pages.md)
- [资料导入开发说明](how-to-develop-content-intake.md)
