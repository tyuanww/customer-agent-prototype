# How to 在 Mac 选择开发端口并运行服务

## Prerequisites

Node 24.x、pnpm 11.19.0，每次只选一种模式。工程栈及旧 `启动客服Agent.command` 会准备合成目录，禁用业务备份。

## 选择模式

| 入口 | 默认端口 | 用途 |
| --- | --- | --- |
| `pnpm dev` | 无 | S0 合成桌面 |
| `scripts/synthetic-stack/stack.ts` | 43100/43101 | 隔离 PG15、登录、导入发布、公告、检索 |
| `pnpm dev:api` | 3100 | 单独验证 API |
| `scripts/formal-dev-up.mjs` | 43110 | 按专用手册启动 API 和 worker |

Mac 业务保留 `127.0.0.1:43210/43211`，开发、审核登录及合成桌面拒用。[杭州 WSL 已撤销](how-to-remote-development-and-deployment.md)，勿占用原生产 43115/43116、测试 43180/43181。见[端口表](../packages/unified-contracts/src/runtime-ports.ts)和[合同](reference-runtime-ports-and-release-layout.md#端口合同)。

## Steps

### Mac 合成栈

核对 `CUSTOMER_AGENT_STACK_ROOT` 与 `profile.json` 的根、库名、目录和端口。端口随根偏移，PG15 用私有 Unix 套接字及参数 43199。

```bash
stack=scripts/synthetic-stack/stack.ts
node "$stack" status
```

仅新栈用 `start` 初始化和播种。已有库加 `--existing-database` 跳过初始化、迁移、绑定、播种及桌面配置写入。

**固定口令登录。** 仅限已有独立账号、绑定和库的 Mac 工程栈。先停栈，保留原配置。在同根 `profile.json` 设 `"version": 2`、`"environment": "synthetic-local"`、`"identityMode": "password"`。同步更新启动器、备份工具、口令服务和含 `stack-api-main.js` 的 API。旧启动器拒绝 v2。勿把登录模式写进 `api.env`。

```bash
node "$stack" start --existing-database
```

v1 不自动升级，不填 `identityMode`。v1 口令试点每次须前置 `CUSTOMER_AGENT_PILOT_IDENTITY_MODE=password`，否则可能回到合成登录。已就绪的后台口令栈可将上例 `start` 换成 `restart`。固定版沿用 `--runtime-release`，勿普通重启。

按输出启动桌面。`api.env` 的 `CUSTOMER_AGENT_QUERY_MODE=intake-compat` 对应桌面 `CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE=faq-v2`。切换前停栈。v2 须通过 API、口令和 worker 核验，`desktop` 或 `packaged-profile` 才可写仅账号配置。

### 单独开发 API

用隔离库的两个登录及私有密钥，按[配置表](reference-api-runtime-config.md#2-当前变量)导出必填变量。换端口须设 `CUSTOMER_AGENT_API_PORT` 并改下方地址。

```bash
CUSTOMER_AGENT_PROFILE=formal-dev AUTH_MODE=mock pnpm dev:api
```

## Verification

- [S0](tutorial-first-run.md) 验证狐狸头、查询与复制。工程栈用 `lsof` 核实 PID 和回环监听。库和服务正常且 `worker access: ready` 后跑桌面 E2E。worker 只探测权限，写事务核对登录、地址、库名、OID 和 PG 启动时间。
- API 的 health 查存活，ready 查依赖。改后跑 `pnpm docs:check` 和 `git diff --check`。

```bash
curl --fail --silent http://127.0.0.1:3100/health
curl --silent --include http://127.0.0.1:3100/ready
```

## Troubleshooting

- 同根含别名限一个写命令。前台就绪释放锁，退出清理前重取。遇 `busy` 查 `status`。只停本栈进程，只复用同工作树同一 Node 入口。另一栈另选根。
- Mac 已有库若服务仍在而 PG 已停，拒启。失败只回收本次新建且归属明确的进程。遇 `startup cleanup failed` 查 `status` 和 PG 日志，勿强停。
- 换库、单独重启 PG 或升级后，核对根和库，执行 `node "$stack" stop` 再按原模式启动。
- worker 异常查角色、只读设置与日志。登录失败或内容变更时核对两个回环地址并重登，勿播种。缺脚本查 `pnpm help:dev`。

## Related

[环境隔离](explanation-environment-boundaries.md) · [macOS 语义检索与冻结发布](how-to-run-macos-semantic-query.md)
