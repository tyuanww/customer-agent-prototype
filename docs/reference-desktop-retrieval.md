# 桌面语义检索

**intake Query** 每次重取资格及完整快照，Main 检索，凭展示句柄复制原文。禁退旧链。见[选款及弃权](reference-project-architecture.md#桌面查询与工作台装配)。

以下管道限 ProductSearch。

[原理](explanation-desktop-retrieval.md) · [启动](how-to-run-macos-semantic-query.md) · [冻结点](plans/2026-09-10-macos-semantic-query-freeze.md) · [候选展示规则](plans/2026-09-07-natural-language-search.md)

Main 排序，renderer 不调模型。有快照则问句、标题不传 `/v1/search`。未装配时用 D1–D5 合成 HTTP。`synthetic-offline` 无此链路。

索引、hydrate、正文向量和偏好默认存于 `~/.customer-agent-synthetic-stack/`，禁止入库或打包。产品、CLI、管理台和运行时按 [API origin](plans/2026-09-19-p7-origin-keyed-retrieval.md) 隔离，旧文件复制后只写带哈希后缀的文件。

自动化 PR #80 多问法、#81 向量、#82 hydrate、#83 路由与非激活窗口。M5 与真实 SKU 未验收。MENOKIN 替换澄芽/雾屿须另批，获批后仓外重跑 `retrieval:questions`、`retrieval:embeddings`，再登录或跑 `retrieval:hydrate`。客户原文禁止入库。

## 管道

```
顾客问句
  → 可选 MiniMax 查询规划 JSON {intent, queries[1..3]}
  → 每条 query：BM25(title×3, question/questions[]×2.5) ∥ 仓外 embedding(answer)（失败则 BM25(answer×1)）
  → RRF k=60，池 24
  → 可选 MiniMax 重排 Top 8（只返回已有 scriptId；只发 id + 标题）
  → 弱命中弃权：问句二元组必须打中标题/问法（不算正文），且 RRF ≥ 1/(60+20)；否则 no_hit
  → hydrate 原文，按 intent 路由过滤全店 / 活动 / SKU
  → 卡片 Top 3
```

开关 OFF、缺 key、超时或解析失败：跳过规划与重排，BM25+RRF 直出。禁止把话术正文发给 MiniMax。

`hybrid-retrieve.ts` 注入[检索核心](../packages/retrieval-core/README.md)的单字和相邻二字，BM25 `k1=1.2`、`b=0.75`。`query-analyze.ts` 只扩展检索式，`retrieval-quality.ts` 管停用词和弃权。

## Overlay 与 session 失效

[OVL-01](reference-project-architecture.md#53-桌面-overlay-单一状态所有者ovl-01) 管唯一 reducer、迟订阅重放、ACK、超时与代次。handoff id 0 仍读初始 parked。Main 核身份，忽略迟到事件。会话变化取消查询和复制，清空内容，存活 Query 复焦。重建保留 release 与序号。

## 公共表面

| 名称 | 位置 | 默认 / 约束 |
| --- | --- | --- |
| `product:retrieval-preference-get/set` | 查询胶囊 | 默认 ON，拒绝无效值 |
| `CUSTOMER_AGENT_RETRIEVAL_INDEX` | `loadRetrievalPipeline` | `scripts[]` 含 scriptId、title、questionText、answerText，可选 questions[] |
| `pnpm retrieval:questions` | `scripts/enrich-retrieval-questions.ts` | 禁写工作树。仅凭标题和快捷问法补 questions[]。缺 key 或失败保留原行，`--dry-run` 只计数 |
| `CUSTOMER_AGENT_EMBEDDING_INDEX` | `loadDenseCatalog` | `rows[]` 含 scriptId、contentHash（正文 SHA-256）、vector，默认 embo-01 |
| `pnpm retrieval:embeddings` | `scripts/embed-retrieval-index.ts` | 正文 type=db，查询 type=query。哈希不符或失败用正文 BM25 |
| `CUSTOMER_AGENT_HYDRATE_INDEX` | `loadHydrateCatalog` | releaseId 须等于 content_current，行须为 SearchCandidate。登录后按公告分页对齐，空快照或较小种子不覆盖。开发态自动挂已有文件 |
| `pnpm retrieval:hydrate` | `scripts/sync-retrieval-hydrate.ts` | 手动写快照 JSON。禁写工作树，`--dry-run` 不写 |
| `CUSTOMER_AGENT_RETRIEVAL_TELEMETRY` | `loadRetrievalTelemetryStore` | `retrieval-telemetry.<id>.json` 仅记 queryId、命中、曝光 scriptId 与复制标志 |
| `pnpm retrieval:never-hit` | `scripts/report-retrieval-never-hit.ts` | 未曝光、曝光未复制及 no_hit 率 |
| `CUSTOMER_AGENT_RETRIEVAL_PREFERENCE` | 偏好路径 | 默认目录 `retrieval-preference.json` |
| `MINIMAX_API_KEY` | main `minimax-chat.ts` | 未设置则智能检索等同 OFF |
| `MINIMAX_BASE_URL` | 同上 | 默认 `https://api.minimaxi.com/v1` |
| `MINIMAX_MODEL` | 同上 | 默认 `MiniMax-M3` |
| 规划超时 | `minimax-plan.ts` | 1800ms |
| 重排超时 | `minimax-rerank.ts` | 2500ms；只看前 8 条 |

跨模块 [ARC-01](reference-project-architecture.md#51-统一架构手写合同arc-01) 校验互斥的 `content`、`sop`、`no-hit` 和 `failure`，Query 仅持 `QueryAccessView`。最多三条内容，1–3 名次和复制句柄分别唯一。SOP 分支 ID 和正步骤序号唯一，`sourceStepId` 指向决策，目标必须存在，坐席选分支。

[SOP](reference-project-architecture.md#sop-pipeline-source-and-release-projection) 用发布场景词和严重性顺序，缺序失败，`SopFlow` 不混排。图文同写，缺元数据或图片则失败。`desktop-composition.ts` 只接 Query 会话、DSH 和 OVL 取消。

[API](reference-project-architecture.md#int-api-unified-query-composition) 排序前核对 ACL 与当前发布。`release_items` 缺项报 `RELEASE_INDEX_ITEM_GAP`。`/v1/search` 不返 SOP 流。`query-api-adapter.ts` 解析 `SearchResponse`、503 `OverloadedErrorEnvelope` 和 `retry-after`。仅 `SOURCE_GATE_NOT_READY` 带四种获批 `sop_reason` 之一时保留 SOP 不可用类型，其余异常归通用错误。`ProductSearch` 管排序、候选来源、复制和事件。

## 失败

| 情况 | 坐席看到 |
| --- | --- |
| hydrate 发布已失效且磁盘未对齐 | `STALE`。逐次 `refreshAnnounce` 续租，点「登录」回写快照，勿用 `stack start` |
| ID 不符、过滤为空或弱命中 | `no_hit`。不回退 HTTP，不用余弦 0.7 |
| hydrate 检索 | `collection_disabled`。仅 `/v1/search` 写 query_events，曝光查本机 telemetry |
| MiniMax 超时、非 2xx 或非法 JSON | 记日志，回退 BM25 |
| 偏好写入失败 | preload 回读磁盘 |

[OBS](reference-project-architecture.md#obs-01-观测机制) 已记录 API 脱敏 trace。桌面复制、overlay、Dashboard 仅有 `StageRecord` 转换器，搜索仍用表中 telemetry，跨端 trace 尚未接入。

`rel_6` 查发货走快照，绕过 `judgeSearch`。关闭智能检索仅本机排序。

## Related

- 实现：`apps/desktop/src/main/retrieval-pipeline.ts`、`hydrate-catalog.ts`、`product-announce.ts`、`product-search.ts`、`doc2query-generate.ts`、`retrieval-index-store.ts`、`minimax-embed.ts`、`retrieval-embeddings-store.ts`
- 纯函数：`apps/desktop/src/shared/` 下另见 `doc2query.ts`、`retrieval-index.ts`、`dense-retrieve.ts`、`query-route.ts`
- 冻结 HTTP 判定仍在 `apps/api/src/search-decision.ts`
