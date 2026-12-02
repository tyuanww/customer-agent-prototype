# 在 DBeaver 验收客服数据

打开 DBeaver 左侧的 **杭州客服正式库（只读）**，展开 **数据库 → customer_agent_formal → 模式**。如果需要重新登录，在 Mac 的「钥匙串访问」中搜索「杭州客服正式库 DBeaver」。

## 查看发布和资料批次

安装下文的验收视图后，在 **analytics → 视图** 中双击视图，再打开 **数据** 页。如果列表没有更新，右键 **analytics** 选择 **刷新**。

| 想确认的事 | 视图 | 每一行代表什么 |
| --- | --- | --- |
| 正式库当前指向哪个发布 | `owner_current_release` | 当前发布版本，包含编号和发布时间 |
| 当前发布里有哪些话术 | `owner_published_wording` | 一条发布话术，包含正文、领域和适用时间 |
| 文件导入或解析走到哪一步 | `owner_material_batches` | 同一租户的一次导入批次或解析任务，包含状态、开始和结束时间 |

话术视图以 `content_current` 指向的已发布版本为准。它读取 `release_items` 中的原版记录，以及 `release_lineage` 关联到的已发布条目。坐席界面还会按店铺、授权、适用时间和条件筛选。资料批次视图包含已发布、待处理和失败的记录，状态分别来自导入和解析流程。原始文件地址、上传人和审核备注留在原有管理入口。

## 查看使用统计

在 **public → 视图** 中打开 `vw_owner_agent_daily`，可查看每位坐席每天的查询、命中和复制次数。其余三个 `vw_owner_*` 视图分别用来查看原问题、展示的话术和未命中的问题。也可以在 SQL 编辑器运行下面的查询。

四条常用查询

### Q1 坐席都问了什么、库里匹配上了吗

```sql
SELECT * FROM public.vw_owner_asked_questions ORDER BY asked_at DESC LIMIT 50;
```

列名说人话：`asked_at` 提问时间、`agent` 坐席、`question` 提问内容、
`library_matched` **话术库里找到了内容**（true/false）、`waited_ms` 等了多久。

> **重要**：`question` 可能是空的，且 `question_retention` 列会写 `suppressed`。
> 那是脱敏策略的结果，**不是查询写错了**。

### Q2 每次提问给坐席看了哪几条、他抄了哪一条

```sql
SELECT * FROM public.vw_owner_shown_scripts ORDER BY asked_at DESC LIMIT 50;
```

> `copied_to_clipboard = true` 表示坐席已将话术复制到剪贴板。系统只采集到复制这一步。

> **`snapshot_was_stale` 这一列**：`true` 表示坐席当时用的是**旧的本机快照**，
> 他看到的那条话术可能**已经被改过或删掉了**。想知道「哪些已删话术还在被坐席看到」，
> 就查这一列：
>
> ```sql
> SELECT * FROM public.vw_owner_shown_scripts WHERE snapshot_was_stale ORDER BY asked_at DESC LIMIT 50;
> ```
>
> 只想看「坐席当时真正看到的」，加 `WHERE NOT snapshot_was_stale`。

### Q3 哪些问题在库里没找到

```sql
SELECT * FROM public.vw_owner_unmatched_questions ORDER BY asked_at DESC LIMIT 50;
```

> **信息缺口（已知）**：未命中时系统**不记录「比对过哪些候选」**，
> 所以这个视图只有提问、没有候选列。这是设计如此，不是漏写。

### Q4 每个坐席每天问了多少、命中多少、抄了多少

```sql
SELECT * FROM public.vw_owner_agent_daily ORDER BY day DESC, questions DESC LIMIT 100;
```

`copy_rate` 是**「抄 / 问」**，不是「发送成功率」。当天没提问的坐席不会出现在结果里。

## 统计口径

- **未命中时看不到比对过什么。** 只有「问了这个、没命中」，没有候选列表。
- **「抄了」不等于「发了」。** 系统记录到复制为止；发送发生在被支持的工作台里，采集不到。

## 维护视图

发布和资料批次视图由 `scripts/ops/customer-agent-owner-acceptance.sql` 安装，数据库校验器核对定义和只读权限。原有统计视图由迁移 `0018_owner_read_views` 管理。

先部署同一版本的数据库校验器，再由数据库维护连接执行安装脚本并验证三张视图。需要回退视图时，用维护连接执行以下语句，再运行数据库校验。已发布话术、资料和统计仍由原有业务表保存。

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP VIEW IF EXISTS analytics.owner_material_batches,
  analytics.owner_published_wording, analytics.owner_current_release;
COMMIT;
```

**改了 `query_events` / `candidate_impressions` / `adoption_events` / `app_users` 的列，
必须同步改这个 overlay**：视图引用的列一旦被改名或删除，四个视图会一起报错，
护栏是 `packages/database/src/verifier.ts` 里的 `REQUIRED_VIEWS`——
漏改会在迁移验证阶段直接失败，不会静默带着坏视图上线。

## 查看权限

`app_owner_read` 对 `query_events` 等基础表**没有任何权限**（`SELECT` 都会 42501），
可对验收视图执行 `SELECT`。使用统计视图由 `cs_ai_definer` 拥有，以它的权限执行，
统计视图省略 `request_hash`、`hash_key_version`、`tenant_id` 和指纹列。

这是有意的：**语义层是唯一路径**，绕过它就读不到内部字段。

测试库里的 `shinemage_test` 可以在 `dbeaver_sandbox.samples` 编辑样例。客服测试基表由应用角色管理。
