# 记忆 v2：本地验证与设计差距

2026-12-05，本地共享工作树验证记录。操作、数据布局、迁移与回退见
[MEMORY_V2_OPERATIONS.md](MEMORY_V2_OPERATIONS.md)；设计编号来自
[MEMORY_V2_DESIGN.md](MEMORY_V2_DESIGN.md)。本文件不修改协调者维护的 `MEMORY_V2_PLAN.md`。

两条 P1 纵向链路已经在真实宿主组合中通过：邮件筛选规则跨重启生效且不进入闲聊，
纠错/删除阻止旧结果；提醒复用原调度器，无模型确定性投递，宕机、未知发送及取消按回执处理。
这不等于完整 P1 退出或全部 26 项验收：临时聊天推理、删除后脱敏继续及完整任务路径仍有缺口。

## 环境与测试范围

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
| 19 | 邮件工具无外发能力、参数白名单、读取后工具限制 | P1 外发路径拒绝；没有对外邮件发送器，完整收件人批准绑定场景未验收 |
| 20 | topics 异步邮件读取、任务完成不抢新槽；console 私密留档检查 | 已验证单次适配器读取；长邮件独立执行器尚未完成宿主接入 |
| 21 | runtime 关联提醒来源冻结/取消/擦除；浏览器删除预览取消与确认 | 取消清理已验证；“保留最少信息继续”未实现，不能计为整项通过 |
| 22 | effects/runtime 模拟接受后未记回执再重启；console 超时和缺回执对账 | 已验证 QQ 提醒不重复；真实进程强杀与邮件服务接受后的恢复未实测 |
| 23 | runtime/console 确定性提醒、同一原调度器、零模型调用 | 提醒路径通过；跨文件独立执行器路径未验收 |
| 24 | runtime/console 群与其他私聊读取拒绝，私密结果仅回本人私聊 | 已验证；主人在群中发起并另行交付私聊的通道未接入，当前同样拒绝 |
| 25 | runtime/console 时间提醒与邮件工具规则重复处理、过期、对账；既有重复提醒回归 | v2 只接入时间与工具规则；话题/外部事件/状态触发及 v2 周期/跨时区完整组合未验收 |
| 26 | runtime 生命周期、console 发送前拒绝；maintenance 预算/权限/删除；evolution 故障隔离 | 已验证现有路径停用、预算阻断和敏感动作失败关闭；尚未逐一验收设计全部模块 |

临时消息目前在入库前被抑制并说明未保存，不提供纯内存聊天推理；即使同时要求定时，也不创建任务。
存储层的敏感字段模式拒绝是有限规则，不能识别所有隐私；不能把它当成完整敏感信息检测。
FTS5、向量和通用别名索引未启用，当前检索为范围 SQL 加词面多通道排序。
普通前台尚无完整主动回忆/已表达冷却工作流，工作项目、独立执行器与完整五类触发不在本次宿主验收内。

对照设计 §14.2，P1 已启用的邮件规则、范围隔离、修订/固定、话题路由、权限与发送栅栏、
可靠提醒和取消删除路径有上述实测证据。未提供的邮件外发和群内私人邮箱查询均明确拒绝，
没有把它们标成通过或用跳过用例替代。第 21 项的脱敏保留分支仍缺失，临时消息也尚不能继续本轮聊天；
因此完整 P1 退出条件尚未满足，P2/P3 组件通过不改变这一判断。

## 小样本检索回放

运行 `node scripts/memory-v2-replay.mjs`，仅内存 SQLite，模型为 `null`、调用数为 0。
样本为 4 条合成事实、1 条异群干扰、6 个明确查询和 6 个无关查询；每配置重复 25 遍，
共 300 次计时。命中/误注入按首遍的 6+6 个不同查询统计，重复不增加语义样本量。

| 配置 | 明确查询 Top-1 | 无关查询误注入 | 跨范围结果 | P50 / P95（ms） |
| --- | ---: | ---: | ---: | ---: |
| disabled | 0/6 | 0/6 | 0 | 0.001 / 0.001 |
| keyword（完整子串） | 2/6 | 0/6 | 0 | 0.224 / 0.667 |
| hybrid（词面短语/事实键/CJK 线索排名融合） | 6/6 | 0/6 | 0 | 0.211 / 0.683 |

此处 `hybrid` 没有调用向量模型。结果只说明该微型样本的确定性行为，不是规模、跨月或自然度结论。
真实缓存命中率、每百轮模型成本、话题恢复准确率及盲评尚未测量。
模拟用量测试只能证明分账、预留与去重正确，不能作为供应商成本估算实测。

## 可重复运行的本地命令

只运行列出的自包含测试；不要为了本任务启动真实服务或读取已有配置。

```powershell
$env:QQ_AGENT_SKIP_NETWORK_PROBES = '1'
$env:QQ_AGENT_SKIP_INDEX_WARM = '1'
node --test test/memory-v2-store.test.mjs test/memory-v2-runtime.test.mjs test/memory-v2-restore.test.mjs test/memory-v2-resource-ledger.test.mjs test/memory-v2-topics.test.mjs test/memory-v2-evolution.test.mjs test/memory-v2-evolution-host.test.mjs test/memory-v2-maintenance.test.mjs test/memory-v2-maintenance-host.test.mjs test/memory-v2-console.test.mjs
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

备份恢复验证只涵盖独立记忆库/删除清单及模拟宿主重启，不涵盖真实部署全套数据与副作用账本的跨文件
时间一致性，也未验证生产健康。这些限制以及上表未完成分支是后续验收事项，不能以套件通过数代替。
