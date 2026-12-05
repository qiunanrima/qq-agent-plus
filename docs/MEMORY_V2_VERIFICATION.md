# 记忆 v2：本地验证与设计差距

2026-12-05，本地共享工作树验证记录。操作、数据布局、迁移与回退见
[MEMORY_V2_OPERATIONS.md](MEMORY_V2_OPERATIONS.md)；设计编号来自
[MEMORY_V2_DESIGN.md](MEMORY_V2_DESIGN.md)。本文件不修改协调者维护的 `MEMORY_V2_PLAN.md`。

两条 P1 纵向链路已经在真实宿主组合中通过：邮件筛选规则跨重启生效且不进入闲聊，
纠错/删除阻止旧结果；提醒复用原调度器，无模型确定性投递，宕机、未知发送及取消按回执处理。
本次补齐第 21 项的显式脱敏提醒继续及第 24 项的主人群内发起、私聊交付通道。
这不等于完整 P1 退出或全部 26 项验收；其他并行模块的改动与未验收分支仍单独记录。

## 第 4、10 节检索接入

实现与配置见 [MEMORY_V2_RETRIEVAL.md](MEMORY_V2_RETRIEVAL.md)。本次补齐范围物理分区的中文 FTS5、
经来源/结构校验的别名和带权标签、可关闭且按供应商/模型版本/维度隔离的向量、成员独立的有界重建、
簇级 RRF、保守歧义处理、普通 recall 工具与维护预算，以及只读模拟 trace。
同步 store/recall 接口保持兼容；普通工具使用异步编码路径，向量缺省关闭，传输只由宿主注入。

`memory-v2-retrieval.test.mjs` 使用临时库、合成身份与可控时钟，检查：

- NFKC、CJK 单/双/三字 FTS、短词回退与 MATCH 参数安全，别名/标签类型、范围、权重、重复和来源校验。
- 私聊、群 A/B、账号、主体/条件/时效/提及策略、fiction 与原始来源筛选；重复碎片不累计簇分数，歧义/弱线索可返回零。
- 磁盘续跑、行数/字符上限、跨连接租约、成员授权/禁记隔离、范围轮转、崩溃尝试上限与分词/模型换版。
- 预算不足、编码异常/超时、索引故障的词面回退；未知用量保留预留，迟到的有效用量只结算、不回填缓存。
- 范围/调用者/epoch/模型缓存键、模拟零写入/零调用、查询/重建在途删除、源删除同步清理及旧备份重放删除。

`memory-v2-retrieval-host.test.mjs` 通过真实 `createApp`、OneBot 入站、Orchestrator、
`recall_memory`、LLM 工具回合、SendQueue 与认证 HTTP 执行；仅模型/embedding/QQ 传输为本地合成适配器。
检查无词面重合的追忆确实经过编码和 recall 进入下一次生成，仅投递当前私聊；群私密干扰不进入模型或日志。
HTTP 模拟可复用有效向量，`total_changes()` 与调用数不变；编码等待中经 HTTP 删除后，没有下一次生成或投递。

2026-12-05 最终顺序回归结果如下，计数不与其他章节的历史运行相加：

| 本次验证 | 结果 |
| --- | --- |
| 检索组件及真实宿主检索 | 26 个组件测试及 1 个宿主测试均通过，包含在下行全集中 |
| 全部 `memory-v2-*.test.mjs` 与下列 15 个既有宿主回归文件，`--test-concurrency=1` | 387 项通过；失败、取消、跳过均为 0；耗时 188.762 秒 |
| 检索及接入文件定向 ESLint；`git diff --check` | 通过 |

最终全集的准确命令为：

```powershell
$env:QQ_AGENT_SKIP_NETWORK_PROBES = '1'
$env:QQ_AGENT_SKIP_INDEX_WARM = '1'
$env:TEMP = 'C:\Users\QiuNan\AppData\Local\Temp\opencode'
$env:TMP = $env:TEMP
$memoryTests = Get-ChildItem test -Filter 'memory-v2-*.test.mjs' | Sort-Object Name | ForEach-Object FullName
node --test --test-concurrency=1 @memoryTests test/llm.test.mjs test/reminders.test.mjs test/reminder-repeat.test.mjs test/reminder-create-dedup.test.mjs test/reminders-api.test.mjs test/effect-ledger.test.mjs test/store-recent-outbox.test.mjs test/send-failure-outcome.test.mjs test/session-storage.test.mjs test/sessions-usage.test.mjs test/sessions-prune.test.mjs test/ingest-defer-integration.test.mjs test/ingest-defer-stop.test.mjs test/ingest-deferred-store.test.mjs test/keyword-blacklist-ingest.test.mjs
node node_modules/eslint/bin/eslint.js src/memory-v2/retrieval.js src/memory-v2/retrieval-schema.js src/memory-v2/retrieval-config.js src/memory-v2/embeddings.js src/memory-v2/rank.js src/memory-v2/maintenance-budget.js src/memory-v2/resource-ledger.js src/memory-v2/config.js src/memory-v2/store.js src/memory-v2/index.js src/memory-v2/maintenance.js src/memory-v2/routes.js src/console/app.js test/memory-v2-retrieval.test.mjs test/memory-v2-retrieval-host.test.mjs scripts/memory-v2-replay.mjs
git diff --check
```

本次未修改 UI、未启动真实服务、未读取现有配置，未调用外部模型或发送真实 QQ/邮件；未推送或部署。
向量为范围内精确余弦，不是 ANN；仍扫描授权词面集合，没有大库容量、真实 embedding 质量、供应商时延/成本或自然度结论。
别名/标签目前是可信内部写入 API，没有自动提取或新增管理编辑页面。

## 第 21、24 项本次验证

本次使用 `test/memory-v2-cases-21-24.test.mjs` 的真实 `createApp`、OneBot 入站、
Orchestrator、ReminderStore、EffectLedger、SendQueue、SQLite 和认证 HTTP/SSE；
仅替换 QQ、邮箱与模型传输。新路径本身不调用模型。所有身份、正文和适配器均为合成数据。
当前分支为 `codex/remove-memory`；未提交、推送或部署，未连接生产或读取现有配置。

| 本次实际命令组 | 结果 |
| --- | --- |
| `node --test test/memory-v2-cases-21-24.test.mjs` | 22 项通过（21 个子场景及父测试），0 失败、取消、跳过 |
| console/store/runtime/restore/evolution-host/work-host，顺序运行 | 96 项通过，0 失败、取消、跳过 |
| reminders/reminder-repeat/reminder-create-dedup/reminders-api/effect-ledger/store-recent-outbox/send-failure-outcome/work，顺序运行 | 117 项通过，0 失败、取消、跳过 |
| 本次修改源文件与新测试定向 ESLint；`git diff --check` | 通过 |

可重复运行的准确命令：

```powershell
$env:QQ_AGENT_SKIP_NETWORK_PROBES = '1'
$env:QQ_AGENT_SKIP_INDEX_WARM = '1'
node --test test/memory-v2-cases-21-24.test.mjs
node --test --test-concurrency=1 test/memory-v2-console.test.mjs test/memory-v2-store.test.mjs test/memory-v2-runtime.test.mjs test/memory-v2-restore.test.mjs test/memory-v2-evolution-host.test.mjs test/memory-v2-work-host.test.mjs
node --test --test-concurrency=1 test/reminders.test.mjs test/reminder-repeat.test.mjs test/reminder-create-dedup.test.mjs test/reminders-api.test.mjs test/effect-ledger.test.mjs test/store-recent-outbox.test.mjs test/send-failure-outcome.test.mjs test/memory-v2-work.test.mjs
node node_modules/eslint/bin/eslint.js src/memory-v2/schema.js src/memory-v2/forget-journal.js src/memory-v2/reminder-continuations.js src/memory-v2/private-mail.js src/memory-v2/store.js src/memory-v2/index.js src/core/reminders.js src/console/app.js test/memory-v2-cases-21-24.test.mjs
git diff --check
```

第 21 项逐一检查：必须明确提供新的 1–200 字提醒正文；空值、过长、敏感字段、身份覆盖、
未确认与无权限请求均拒绝，原提醒不因无效输入被擦除。删除预览冻结来源，重启仍可确认；
源事件、修订、血缘和原调度正文被删除，仅显式替代文字与投递所需标识保留。
单条聊天命令与调度确认前中断的创建也可继续。到期仍由原循环决定，不调用模型。
旧 v2 布局在无 `forget_plans` 表时升级为 v3，原提醒仍在，升级后的预览与确认可跨重启恢复。

恢复场景同时回滚 `memory.sqlite`、`messages.sqlite` 和 `reminders.json`，独立删除权威保持最新。
覆盖提醒创建之前及删除之前的快照；两种恢复均只产生同一个批准的 occurrence。
已送达、取消、过期和未知投递不能回滚成新的可发送实例；停用且已固化时也会先替换旧调度正文。
覆盖删除清单提交后本地失败、接受发送后回执写入失败、缺消息 ID、明确失败的有限退避、过期、
人工确认未送达后保留退避时刻、过期基准与重试计数再投递，以及旧人工回执不能解除更新的未知投递。
P3 关联删除的清单追加失败与确认丢失恢复回归也通过。

第 24 项在真实群入站中分别验证群友、未配置主人、缺省授权、单侧授权、拒绝与授权服务异常均不读取；
主人必须明确要求“整理我的邮件并私聊我”，并通过来源群和目标私聊两次授权。
私聊筛选规则仅在私有调用中应用，群确认及群工具返回只含固定状态。
邮箱正文、标题、发件人和被过滤的广告标记不进入群模型请求、HTTP/SSE、留档、outbox 正文、
会话线程、回显和捕获日志。工具参数不能改变所有者或投递目标。
排队时更换主人、任一侧撤权、授权异常、账号变化/丢失、停用、暂停、私聊非活跃时段、群拒绝或任一侧 epoch 改变
均阻断传输；在途读取被撤权或停用后也不能交付。
重复消息、追赶入站、重启和未知传输均不自动重发，适配器异常与畸形结果只显示固定错误。

本次不修改 UI；脱敏继续从聊天命令或认证管理接口操作，管理页当前确认删除仍选择取消关联任务。
未执行真实 QQ/邮箱服务、真实进程强杀、浏览器新交互、生产健康或部署备份演练。
第 24 项的未知写入/重启证据不包含把副作用账本同时回滚的全套恢复；其恢复仍需人工对账。
早期 UI 与套件计数为此前记录，不累加为本次证据；最新检索回放及全集结果分别见对应章节。

## 此前环境与测试范围

环境为 Windows x64，Node `v26.4.0`，内置 SQLite `3.53.2`。
使用合成身份、独立空临时库、可控时间、模拟 QQ/邮件/模型传输；控制台 HTTP/SSE 与 Chromium
只连回环服务。没有接触生产、现有数据目录、凭据、用户配置或其他工作树，没有真实模型调用或外部发送。
结果对应当次测试的本地共享树；其他模块仍有独立未提交改动，不将其计作本次新增实现。

| 验证组 | 结果与实际边界 |
| --- | --- |
| 10 个记忆套件 | 134 项通过，0 失败、取消、跳过；含 store/runtime/restore/resource-ledger/topics/evolution/evolution-host/maintenance/maintenance-host/console |
| 15 个既有宿主回归文件 | 顺序运行 126 项通过，0 失败、取消、跳过；覆盖提醒、effects、发送、会话、LLM 与入站 |
| 专用 Chromium | 1 项综合测试通过，覆盖生命周期、来源、固定冲突、禁记、停用检查、对账、重载、取消、删除及迟到响应；含 390px 窄屏 |
| 真模块与 UI 冒烟 | 44 项通过，0 跳过 |
| 渲染 / 滚动 / 用量 | 分别 212 / 25 / 39 项断言通过 |
| 所属宿主、运行时、UI 与新增集成/浏览器文件的定向 ESLint | 通过 |
| 全量 `npm run lint` | 失败：6 个其他测试文件内共 7 个错误，详见下文 |

桌面和窄屏截图已打开检查，路径为
`test-results/memory-v2-memory-lifecycle-1ce84--desktop-and-narrow-screens-chromium/memory-desktop.png`
和同目录的 `memory-narrow.png`。浏览器测试只允许一条刻意注入的 HTTP 409 控制台错误，
没有未预期页面错误或模块/QARegistry 警告；不把模拟冲突当成真实失败漏报。
这套浏览器测试没有开启并操作 P3 成长审核等完整界面流程。

既有宿主回归初次并行运行时，`ingest-defer-integration.test.mjs` 的入口耗时为 504ms，
超过原有 150ms 断言；同组顺序运行全部通过。没有改动这条断言或跳过用例，
当前证据只能说明顺序运行未复现，不能据此保证并行负载下的延迟。

## 宿主边界的证据

`test/memory-v2-console.test.mjs` 通过 `createApp`、OneBot 入站、实际编排器、模拟模型、
SendQueue、SQLite、认证 HTTP/SSE 和重启执行，检查实际请求及投递，而不只检查工具返回值。

- 私密结果不出现在会话 HTTP 列表/详情、SSE、留档文件、outbox 正文、会话线程、聊天存档、
  自回显、引用富化、事故记录和捕获日志；仍保留安全状态与用量。
- 读取结果后禁止其他工具；供应商错误正文不泄漏，已用私密上下文时不切备用端点。
- 验证消息的原始入站文字先于富化保存；组装话题时只使用已存在的 `raw_events.kind='user'`，
  旧聊天归档与外部引用展开不能变成新的可信证据。
- 修改失败回滚来源与修订，错误只含固定码；重复消息在重启后仍不重做变更或确认发送，
  主动新发的不同消息 ID 可重试。
- 模型请求中途纠错/删除，以及排队期间撤权、授权适配器异常、账号切换、禁用与移除投递会话，
  都不能继续发送旧私密结果。
- 提醒排队期间切换账号、丢失账号信息、停用记忆/提醒、移除会话或暂停运行不发出消息，
  不标为完成，也不调用模型。新增账号竞态测试曾在修复前复现真实发送调用，修复后通过。
- 覆盖创建投影中断、保存失败、过期、成功发送后本地投影失败、未知发送、缺少消息 ID、
  回执保存失败后的回显隔离、人工对账中断恢复，以及发送前/在途取消。

`test/memory-v2-topics.test.mjs` 还直接检查编排器送入模型的实际 messages：考试 → 图片 →
明确恢复考试时只包含选中的话题来源；旧 lifecycle 文本、别群、私聊和别账号来源不混入。
演化与整理的宿主套件在当前树中也通过，但不据此推定尚在开发的工作模块已经接入。

## 设计 26 项映射

“已验证”仅指下表写明的断言范围。自然度、真实服务能力与未实现分支不由合成测试替代。
下表中的文件均位于 `test/`。

| 编号 | 当前证据 | 范围或缺口 |
| --- | --- | --- |
| 01–02 | `memory-v2-topics.test.mjs`：图片换槽、明确线索恢复、实际生成输入 | 已验证；歧义线索需澄清，暂停槽不靠相似度拉回 |
| 03 | store 的明确线索检索及下方小样本回放 | 已从磁盘备份重开，时钟推进 183 天，核对唯一事件 ID、原文和另一会话的空结果 |
| 04 | store 修订有效期、历史检索、Pin；runtime/console 邮件改口 | 已验证当前值、历史区间和旧生成失效；通用自然语言纠错入口未完成 |
| 05 | store 旧作业提交；maintenance/maintenance-host 迟到抽取与纠错 | 已验证来源时序、epoch 和版本阻断 |
| 06 | store 同昵称不同稳定身份、跨人变更拒绝 | 已验证存储层；没有单独的同昵称浏览器/宿主剧本 |
| 07 | store 授权 SQL；console 群查询拒绝；topics 实际生成输入 | 已验证私聊、群 A/B、账号隔离及控制台模拟查询 |
| 08 | store/evolution 的 assistant 来源与真实回执区分 | 已验证模型自述不能认证购买/偏好；不能保证模型自然语言永不幻觉 |
| 09 | store 重复读取、用户确认来源去重；maintenance 巩固 | 已验证读取不强化，重复证据不计票 |
| 10 | store 提及限制、删除；console 发送和重启栅栏 | 已验证“禁主动提”与“禁止披露”区别、删除及不可重放 |
| 11 | evolution/evolution-host 刷屏、回滚、动态注入 | 组件与宿主通过；P3 缺省关闭，未完整浏览器验收 |
| 12 | store 无关/近似冲突自动候选；回放无关查询 | 可返回零条；没有开展自然度盲评 |
| 13–14 | evolution/evolution-host 来源撤销、剩余证据重算、历史擦除、逐条发布审核 | 组件与宿主通过；跨会话默认关闭；不等于真实隐私审核质量已验证 |
| 15 | store/evolution 设定、虚构、自述和工具回执的证据类型 | 数据层通过；共同扮演的完整产品流程未接入 |
| 16 | runtime 明确独立命令；topics 显式暂停；console 鉴权删除 | 已验证含糊表达不删库，明确删除需本人/管理员权限 |
| 17 | store 聚簇与空簇分离；maintenance 原始证据巩固 | 已验证聚合与直接来源；未评价真实语义聚类质量 |
| 18 | store/runtime/console/maintenance 的在途删除；restore 老快照重放 | 已验证旧作业、缓存票据、回复及平台消息不能恢复已删除来源 |
| 19 | `memory-v2-work.test.mjs` 比对每步批准指纹 | 合成邮件的收件人、正文、附件或资源版本发生变化时，执行器在调用适配器前拒绝。 |
| 20 | topics 异步邮件读取、任务完成不抢新槽；console 私密留档检查 | 宿主 HTTP 回放已覆盖隔离执行器的审批、重启续跑和私密邮件结果。话题切换和任务结束保持新话题由 topics 测试单独覆盖，仍缺少同一长邮件流程内的联合回放。 |
| 21 | `memory-v2-cases-21-24.test.mjs`；runtime/console 来源冻结、取消、擦除与对账 | 已验证取消及显式脱敏继续；复用原调度器，停用、宕机和旧宿主快照均保留删除与投递栅栏；真实进程强杀与新 UI 交互未实测 |
| 22 | effects/runtime 模拟接受后未记回执再重启；console 超时和缺回执对账 | 已验证 QQ 提醒不重复；真实进程强杀与邮件服务接受后的恢复未实测 |
| 23 | runtime/console 确定性提醒、同一原调度器、零模型调用 | 提醒路径通过；跨文件独立执行器路径未验收 |
| 24 | `memory-v2-cases-21-24.test.mjs`；runtime/console 默认拒绝、私有结果隔离 | 已验证主人明确群请求经双范围授权只交付本人私聊，群上下文仅有状态；排队/在途撤权、异常、停用与未知发送均阻断或待核对 |
| 25 | `memory-v2-work.test.mjs` 的五类触发和跨夏令时周期用例 | 验证时间、话题、事件、工具与状态触发去重，回执逐次结算，并覆盖跨时区、过期与模糊触发边界。 |
| 26 | runtime 生命周期、console 发送前拒绝；maintenance 预算/权限/删除；evolution 故障隔离 | 已验证现有路径停用、预算阻断和敏感动作失败关闭；尚未逐一验收设计全部模块 |

临时消息目前在入库前被抑制并说明未保存，不提供纯内存聊天推理；即使同时要求定时，也不创建任务。
存储层的敏感字段模式拒绝是有限规则，不能识别所有隐私；不能把它当成完整敏感信息检测。
检索已补齐中文 FTS5、规范化别名/标签与可选向量，详见本文件第 4、10 节接入记录；
向量默认关闭且无内置供应商传输，普通同步读取在关闭向量或编码故障时仍可走授权词面路径。
普通前台尚无完整主动回忆/已表达冷却工作流，工作项目、独立执行器与完整五类触发不在本次宿主验收内。

对照设计 §14.2，P1 已启用的邮件规则、范围隔离、修订/固定、话题路由、权限与发送栅栏、
可靠提醒、取消与显式脱敏删除路径有上述实测证据。群内主人明确请求现已可获准私聊交付；
群内披露邮箱正文与未提供的邮件外发仍拒绝。完整 P1 退出尚不能仅凭第 21、24 项判断，
其他并行模块与其余未验收分支仍需各自证据。

## 小样本检索回放

运行 `node scripts/memory-v2-replay.mjs`，仅内存 SQLite；2026-12-05 的本机环境为 Windows x64、
Node `v26.4.0`、SQLite `3.53.2`、分词版本 `nfkc-cjk-1-2-3-unicode61-v1`。
样本为 5 个目标事件簇、2 条同簇碎片、2 个歧义簇及分布在异群/异私聊/异账号的 32 条干扰；
11 个明确查询（含缩写、昵称、标签和 2 个无词面命中的改述）、6 个无关查询、1 个歧义查询。
每配置重复 25 遍，共 450 次计时，四配置共 1800 次。命中/误注入按首遍不同查询统计，重复不增加语义样本量。

| 配置 | 明确查询 Top-1 簇 | 无关查询误注入 | 歧义查询误注入 | 跨范围结果 / 重复簇 | P50 / P95（ms） |
| --- | ---: | ---: | ---: | ---: | ---: |
| disabled | 0/11 | 0/6 | 0/1 | 0 / 0 | 0.000 / 0.001 |
| keyword（完整子串；不含自动歧义门槛） | 2/11 | 0/6 | 1/1 | 0 / 0 | 1.059 / 3.100 |
| hybrid（词面 + 中文 FTS + 别名/标签 + 簇级 RRF） | 9/11 | 0/6 | 0/1 | 0 / 0 | 2.393 / 5.416 |
| hybrid-synthetic-vector（再加进程内合成向量） | 11/11 | 0/6 | 0/1 | 0 / 0 | 10.494 / 18.209 |

此处 `hybrid` 零编码调用。向量配置使用手写语义映射 `in-process-synthetic/replay-v1`，
计时覆盖本地 SQL、核验、排名及进程内适配器/缓存，不含供应商网络；计时时另有本地回归运行，并非隔离性能基准。
450 个向量配置查询产生 18 次查询编码，随后各遍复用缓存；加上 1 次批次补建与 1 次 epoch 变化后的编码，
脚本总计 20 次本地适配器调用，外部模型调用严格为 0。
脚本同时断言缓存 epoch 失效、模拟零写入、删除后旧回复票据拒绝及关闭 FTS/向量后的关键词回退。

合成向量的 11/11 只说明该预设微型样本的接口、隔离、缓存和排序正确，不是 embedding 模型召回质量、规模或自然度结论。
真实缓存输入占比、每百轮供应商成本、话题恢复准确率与盲评尚未测量。
模拟用量测试只能证明分账、预留与去重正确，不能作为供应商成本估算实测。

## 可重复运行的本地命令

只运行列出的自包含测试；不要为了本任务启动真实服务或读取已有配置。

```powershell
$env:QQ_AGENT_SKIP_NETWORK_PROBES = '1'
$env:QQ_AGENT_SKIP_INDEX_WARM = '1'
node --test --test-concurrency=1 test/memory-v2-retrieval.test.mjs test/memory-v2-retrieval-host.test.mjs test/memory-v2-store.test.mjs test/memory-v2-runtime.test.mjs test/memory-v2-restore.test.mjs test/memory-v2-resource-ledger.test.mjs test/memory-v2-topics.test.mjs test/memory-v2-evolution.test.mjs test/memory-v2-evolution-host.test.mjs test/memory-v2-maintenance.test.mjs test/memory-v2-maintenance-host.test.mjs test/memory-v2-console.test.mjs
node scripts/memory-v2-replay.mjs
$env:E2E_PORT = '33219'
node node_modules/@playwright/test/cli.js test --config test/memory-v2.playwright.config.mjs
node test/render-test.mjs
node test/scroll-test.mjs
node test/usage-e2e.mjs
node --test test/ui-smoke.test.mjs test/ui-module-graph.test.mjs test/ui-real-modules.test.mjs test/ui-registry.test.mjs test/ui-modules.test.mjs
```

普通宿主回归使用 `--test-concurrency=1`，避免同时启动大量 SQLite/HTTP fixture 干扰入口延迟断言：

```powershell
node --test --test-concurrency=1 test/llm.test.mjs test/reminders.test.mjs test/reminder-repeat.test.mjs test/reminder-create-dedup.test.mjs test/reminders-api.test.mjs test/effect-ledger.test.mjs test/store-recent-outbox.test.mjs test/send-failure-outcome.test.mjs test/session-storage.test.mjs test/sessions-usage.test.mjs test/sessions-prune.test.mjs test/ingest-defer-integration.test.mjs test/ingest-defer-stop.test.mjs test/ingest-deferred-store.test.mjs test/keyword-blacklist-ingest.test.mjs
```

定向 lint 使用以下实际文件清单：

```powershell
node node_modules/eslint/bin/eslint.js src/memory-v2/index.js src/memory-v2/routes.js src/console/app.js src/core/orchestrator.js src/core/reminders.js src/onebot/sender.js src/core/store.js src/core/sessions.js src/llm/llm.js ui/pages/memory-v2.js test/memory-v2-console.test.mjs test/helpers/memory-v2-browser-server.mjs test/memory-v2-browser/memory-v2.spec.mjs test/memory-v2.playwright.config.mjs
```

此前全量 lint 报告：`agent-wechat.test.mjs` 的 `wechatBindingContext`、
`asset-observer.test.mjs` 的 `invalidateAssetCaches`、`character-life.test.mjs` 的
`buildUserPrompt`/`lifeWillingness`、`persona-switch.test.mjs` 的 `ChatStore`、
`tools-play.test.mjs` 的 `executeTool` 未使用；`browser/character-life.spec.mjs` 未声明 `document`。
上述测试导入和浏览器全局声明已在本地提交 d96acbd 修正，全量 ESLint 复跑通过。

第 21 项新增恢复同时回滚合成记忆库、消息/副作用账本和原调度文件，并保留最新的独立删除权威；
这不涵盖真实部署全套数据的跨文件时间一致性、实际强杀或生产健康。
这些限制以及上表未完成分支是后续验收事项，不能以套件通过数代替。
