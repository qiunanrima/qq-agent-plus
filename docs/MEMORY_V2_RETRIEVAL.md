# 记忆 v2：检索索引、适配器与恢复

2026-12-05，本地实现，对应 [设计 §4、§10](MEMORY_V2_DESIGN.md)。检索由
`src/memory-v2/retrieval.js` 负责，经现有 `MemoryV2Store` 接口接入；复用基础运行时与数据库，开关位于独立记忆管理页。
本次仅使用空临时库、合成身份与进程内适配器，未读取现有配置、调用外部模型、推送或部署。
本地测试与回放数字见 [验证记录](MEMORY_V2_VERIFICATION.md)。

## 配置与默认行为

`memoryV2.enabled` 仍为总运行开关，`graduated` 仅决定固化状态，两者相互独立。
检索子配置由后端校验，缺省值如下；增加配置不会自动接入任何 embedding 服务。

```json
{
  "automaticEnabled": true,
  "ftsEnabled": true,
  "vectorsEnabled": false,
  "batchSize": 16,
  "maxBatchChars": 24000,
  "timeoutMs": 5000,
  "cacheTtlMs": 60000
}
```

上述对象位于 `memoryV2.retrieval`。`batchSize` 范围为 1–64；`maxBatchChars` 为
16000–100000 个 JS 字符；`timeoutMs` 为 10–60000 毫秒；缓存 TTL 为 0–300000 毫秒，0 禁用。
未知字段、错误类型或越界配置拒绝。停用向量保留既有向量与重建进度；停用基础运行停止新调用并清除查询缓存。
从未启用基础模块时不创建记忆库。已有库停用后检查仍先完成删除清单重放，不调用适配器。

## 查询与授权

- `store.retrieve(ctx, options)` 保持同步，提供精确字段、词面、FTS、别名和标签查询。
- `store.retrieveAsync(ctx, options, { signal, guard })` 可做一次预算约束的查询编码，再与当前索引融合。
  普通 `recall_memory` 工具走此路径；每轮一次与身份参数白名单保持不变。
  既有 `memory.recall()` 同步兼容，异步入口为 `memory.recallAsync()`。
- `current` / `tool` 优先完整子串与事实键；`explicit` / `history` / `automatic` 使用簇级排名融合。
  历史查询可读取已结束的版本；事实键按主体、适用条件和有效区间筛选。
- `store.simulateRecall()` 和认证 `/api/memory-v2/simulate` 返回 `{ memories, trace }`，只读；
  可复用仍有效的查询向量，未命中时报告 `VECTOR_QUERY_UNAVAILABLE`，不为模拟调用编码器。

所有通道在 SQL 内先约束账号/会话、来源与披露范围、主体筛选、适用条件、时效、状态、提及策略和冷却，
并核对原事件、血缘与墓碑。无跨范围授权回退；fiction 不进入普通 recall。
私聊、群 A、群 B 与另一机器人账号独立，群内不同成员的写入权与重建授权分别检查。
精确向量相似度仅在当前范围、供应商/模型版本、维度和已授权行内计算，禁止全库 top-k 后过滤。

同簇碎片先在每个通道取最强一条，再做 RRF；空簇以记忆 ID 区分。
独立通道支持有限加分，不直接混加 BM25、余弦与词面分数。自动联想还受留存度、最低词面/别名/标签线索、
歧义和当前倾诉/问题焦点抑制；仅有向量相似不够。读取不增强稳定度，不更新冷却。
普通宿主已由 `association.js` 接通自动注入与表达记账：仅以当前话题核验原文作线索，
最多两簇、合计 400 字符；候选、注入、实际表达分开记录，未表达短冷却 5 分钟，已表达冷却 24 小时。
只有确认发送的文字包含完整规范化记忆内容才记表达，无法证明的改述不计；读取或表达不强化稳定度。
明确完整确认可按来源去重强化。记账仅含 ID、阶段和时间，来源/记忆删除级联并支持删除清单重放。
`automaticEnabled=false` 停止新自动注入并阻断已注入的旧回复，明确 recall 仍可用。
以上是保守词法策略，真实语义质量与自然度盲评仍未测量；宿主及竞态证据见验证记录。

## 中文 FTS 与元数据

分词版本为 `nfkc-cjk-1-2-3-unicode61-v1`：先 NFKC、统一大小写和空白，再将 CJK 单字、双字、三字
及拉丁/数字线索编码为 ASCII token，交给 FTS5 `unicode61`。查询只使用生成的 token 并绑定 MATCH 参数。
每个范围有独立的 `memory_fts_<scope哈希>`，BM25 统计也不会混入私聊或其他范围。
单字/双字、固定梗和缺失/未补齐 FTS 的情况仍有独立授权 SQL 词面回退。
这不是语言学分词或大规模中文检索质量结论。

可信写入方使用 `store.retrieval.setMetadata(ctx, { memoryId, expectedRevision, ticket, aliases, tags })`。
别名类型为 `name`、`nickname`、`acronym`、`phrase`；标签类型为 `topic`、`person`、`keyword`、`project`。
每项是 `{ type, value, sourceId }`，标签可加 `weight`（大于 0 且不超过 1，缺省 1）。
别名和标签各最多 32 项，单值最多 100 字；规范化后拒绝重复、控制字符、敏感字段及不在本记忆直接来源中的证据。
必须本人、当前修订与 epoch 一致；整组更新原子提交，失效旧向量与查询缓存，并安排重建。
显式查询忽略权重低于 0.2 的标签，自动联想忽略低于 0.75 的标签。
校验保证结构、权限与来源链接，不保证别名/标签在语义上一定正确；没有自动抽取、管理编辑 UI 或模型自授权入口。

## 可选 embedding 接口与预算

`createEmbeddingAdapter({ provider, modelVersion, dimensions, embed })` 只包装宿主注入的传输。
宿主通过 `createApp({ memoryV2Adapters: { embeddingAdapter } })` 或 `new MemoryV2({ embeddingAdapter })` 提供它。
代码不读取服务凭据，不内置网络端点，不因启用向量而自动创建供应商客户端。

`embed` 接受 `{ texts, modelVersion, dimensions, scopeId, actorId, purpose, signal }`，返回
`{ vectors, usage?: { prompt_tokens?, total_tokens? } }`。`purpose` 是 `query` 或 `rebuild`；
维度为 1–4096，向量必须有限、非零、维度和数量正确，并归一化。版本应随编码语义改变，不能以同名覆盖模型。
正文将交给宿主提供的编码器；是否允许远端处理以及供应商保留策略由宿主配置和授权负责。

查询使用现有 `recall` 预算，补建使用 `consolidate` 预算；调用前持久预留，实际调用数另记 `embeddings`。
已知 token 用量结算，未知、异常或超时保留预留，不虚构测量值；超时后迟到的有效响应仍结算已付用量，
但不能提交向量、缓存或回复。停用、撤权、模型变化、来源变化、删除 epoch 和租约变化均重新检查。
预算不足、编码失败/超时、FTS 或向量索引不可用时回退授权词面/精确查询，不切换供应商。

查询缓存只含向量、范围/epoch、到期信息与散列键，不存查询正文或返回记忆；最多 64 项。
键绑定范围、调用者、epoch、供应商、模型版本、维度和规范化查询。修订、删除、策略与配置变化使其失效。
模拟不修改缓存或健康状态；无有效向量时在 trace 标注降级。

## 迁移、补建与删除

附加 schema 独立为 v1，不改变基础 `PRAGMA user_version`：

| 表 | 职责与边界 |
| --- | --- |
| `memory_retrieval_schema` | 附加版本；未知版本拒绝打开，不降级读写 |
| `memory_search_documents` | 稳定整数 `search_id` 到记忆/范围映射与来源指纹；记忆删除级联 |
| `memory_fts_partitions` | 范围到 FTS 表及分词版本；正文经 FTS 存储、同步删除 |
| `memory_aliases` / `memory_tags` | 规范化类型、值、权重与直接事件来源；来源/记忆删除级联 |
| `memory_vectors` | `search_id`、范围、供应商/模型版本、维度、来源指纹、epoch 与归一化向量；主键含模型版本和维度 |
| `memory_rebuilds` | 范围/成员/通道/版本/维度的游标、水位、租约、尝试次数、退避与复核状态 |

打开已有库时为现存记忆建立可丢弃的整数映射，不扫描旧聊天或自动恢复已删证据。
新记忆在来源血缘写入后同步补 FTS；向量由原维护循环在事务外编码。
每次维护只处理一个范围的一位成员、一个通道、一个有行数与字符上限的批次，按持久调度顺序轮转。
游标与冻结水位可跨重启续跑；新增记录在下一轮扩展水位，分词/模型版本变化使用对应版本工作。
任务领取即持久记录尝试；崩溃租约也计数，三次失败/耗尽后进入 `review`。
预算、撤权、停用等暂停不消耗失败次数；错误退避 30 秒，不能无限自动重试。

可信维护端可调用 `requestRebuild(ctx, { channel: 'fts' | 'vector', restart: true })` 重置本人成员的游标和复核状态，
再用 `rebuildBatch` 或现有维护循环按批消费。这是内部接口，当前没有新增 HTTP 写入端点或 UI 按钮。
重建向量只补当前允许保留的来源；解除禁记后，已跳过的旧记录如需补建须显式重启重建。

向量提交同时检查租约、epoch、运行/授权、编码版本、原事件和元数据指纹；源删除时同步清除 FTS、元数据和向量。
恢复旧库时先重放独立删除清单，再初始化检索消费者，旧备份的索引不能复活删除来源。
索引不可代替 `memories`、`raw_events`、血缘、墓碑或独立删除权威。

## 已知限制与回退

向量是作用域 SQL 分区上的精确余弦计算，尚非 ANN；词面回退扫描当前授权集合，来源核验也有逐行开销。
没有大范围容量、并发负载、真实 embedding 语义质量或供应商时延/费用结论。
模型关闭/换版保留原向量，当前不自动回收旧版本；FTS 物理分区数量也随范围增加，需后续容量测量。
本地合成向量只验证接口、隔离、缓存、排序与恢复，不能外推真实召回效果。

最小回退是 `memoryV2.retrieval.vectorsEnabled=false`，保留关键词、FTS、别名和标签；
FTS 故障可设 `ftsEnabled=false` 走授权词面路径。需停止所有新工作时关闭 `memoryV2.enabled`，保留数据供检查。
不要为“修复索引”删除来源、墓碑、epoch、删除清单或外部投递账本；仍遵循基础模块的恢复与回退约束。
