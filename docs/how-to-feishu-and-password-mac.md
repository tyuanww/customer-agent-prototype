# 方案 C：本机飞书 + 产品自管账号

[方案 C](plans/2026-09-18-identity-c-password-and-feishu.md) 使用系统浏览器 OAuth 和本窗口令服务，保留一次性登录码与失败锁定。#131 已合入，#129 和 #130 已关闭。仅适用于双入口开发栈。[Mac 已有库口令试点](how-to-development-ports.md#mac-合成栈)禁用飞书和预置绑定。

## 飞书

`~/.customer-agent-synthetic-stack/feishu.env`（`chmod 600`）：

```
AUTH_MODE=feishu
FEISHU_APP_ID=cli_你的
FEISHU_APP_SECRET=你的secret
FEISHU_REDIRECT_URI=https://你的隧道主机/v1/auth/callback
FEISHU_BINDINGS=ou_你的open_id:agent
```

将隧道转到产品 API `127.0.0.1:43100`，飞书控制台回调 URL 须完全一致。

## 账号

默认端口 43101。须提供 `~/.customer-agent-synthetic-stack/password-accounts.json`，权限 `0600`。无默认密码。下列命令仅用于合成账号，随机密码只显示一次，文件存 scrypt 哈希。勿提交明文。

```
pnpm identity:accounts:init          # 拒绝覆盖
pnpm identity:accounts:init --force  # 重建，原密码失效
```

### 准入判据看 Host，不看来源地址

隧道转发也来自回环。两个身份服务按 Host 检查，默认接受 `127.0.0.1`、`localhost`、`[::1]` 和可选端口。临时探针用 `CUSTOMER_AGENT_IDENTITY_ALLOWED_HOSTS`，逗号分隔，禁填生产域名。

## 启动

停止 mock 栈。配置 `feishu.env` 后执行 `stack.ts start`，API 使用 `AUTH_MODE=feishu`，预置飞书 `open_id`，身份服务改用口令，关闭合成自动授权。

## 登录

选择「飞书」或「账号」。飞书 `code` 和 `state` 一次有效，失败重选「飞书」，勿刷新回调页。

API 跟随 `user_info` GET 的 HTTPS 跳转，最终地址只接受 `open.feishu.cn` 与 `accounts.feishu.cn`（https、默认 443）。token POST 不跟随跳转。空地址或非 HTTPS 失败关闭。写仓外 `operator-display-names.json` 失败不会让登录失败。

规格：[飞书 user_info 跳转](plans/2026-09-19-fix-feishu-userinfo-redirect.md)。
