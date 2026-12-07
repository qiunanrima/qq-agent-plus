# 记忆 v2：本地验收记录与剩余边界

2026-12-07 补充：下文计数为 12 月 5–6 日的历史记录。用户对话暴露的话题、
文件工具和向量生产接线问题及本轮组合回放，另见 [衔接排查](MEMORY_V2_DIAGNOSIS_2026-12-07.md)。
历史的合成验收通过不代表这些宿主衔接当时已经完整，也不替代最新全量结果。

验证日期：2026-12-05 至 2026-12-06。依据 [原设计 §13–14](MEMORY_V2_DESIGN.md)，在 `codex/remove-memory`
分支验证本地实现。操作、迁移与恢复见 [操作说明](MEMORY_V2_OPERATIONS.md)，
检索细节见 [检索实现](MEMORY_V2_RETRIEVAL.md)。本文替换此前仅覆盖部分接入的历史判断，
不将旧测试计数累加为本轮结果，也不修改原设计的验收标准。

本轮补齐自动联想及表达冷却、共同虚构删除竞态、临时消息发送栅栏、五类触发宿主入口、
工作管理 UI 和 P3 浏览器流程。设计的 26 项均有下表列明的可重复合成断言；
真实模型自然度盲评、供应商缓存输入与成本、大库容量及部署恢复仍没有证据，不能据此宣称原设计全面结项或可生产固化。

## 环境与隔离

- Windows x64，指定 Node `v22.23.3`，内置 SQLite `3.51.3`。
- Node 路径：`C:/Users/QiuNan/AppData/Local/Temp/qq-agent-node-22.23.3/node.exe`。
- Chromium：`chromium-1248/chrome-win64/chrome.exe`；浏览器只连接 `127.0.0.1` 合成服务。
- 每组测试使用独立 TEMP/TMP、空 SQLite、合成身份、可控回执及假 QQ/邮件/模型/事件适配器。
- `QQ_AGENT_SKIP_NETWORK_PROBES=1`、`QQ_AGENT_SKIP_INDEX_WARM=1`；未使用真实聊天、账号、配置、QQ、邮件或模型服务。
- 仅本地开发、测试与提交；不推送、不打 tag、不发版、不部署、不使用 SSH 或服务器。

本轮原始日志根目录为
`C:/Users/QiuNan/AppData/Local/Temp/opencode/memory-v2-acceptance-f1f5fa76-953a-4c4b-b84f-6f31aa6a59d6/`。
这些临时日志和截图不是部署备份；测试与 fixture 已纳入源码，便于重新生成证据。

## 最终验证结果

| 验证 | 本轮结果 | 日志或边界 |
| --- | --- | --- |
| 全部 28 个 `memory-v2-*.test.mjs` 加 `prompt-safety.test.mjs`，顺序运行 | **398/398**；失败、取消、跳过均为 0；92.793 秒 | `memory-accepted.log`；含混合消息及邮件规则各 4 项新增回归 |
| 全量 ESLint | **通过，退出码 0** | `lint-resumed.log`；最终固定源码全量检查 |
| 完整 `scripts/test-suite.mjs` | **通过，入口退出码 0**；unit 3318 项：3259 通过、0 失败、0 取消、59 个既有跳过；unit 343.526 秒；四个回归脚本也全部通过 | `suite-resumed.log`、`suite-resumed-result.json`；短 TEMP/TMP、并发 4 |
| 独立 `scripts/test-suite.mjs local` | **连续两轮 11/11**；均退出码 0 | `local-verified-1.log`、`local-verified-2.log`；首次清理失败记录保留 |
| 四个独立回归脚本 | **全部通过**；prompt 自测、render 212、scroll 25、usage 39 | 最终完整入口 `suite-resumed.log`；此前独立运行 `ui-accepted-regression.log` 也退出码 0 |
| UI 必需的五组模块/注册/烟测 | **44/44**；失败、取消、跳过均为 0 | `ui-final-modules.log`；退出码 0 |
| 四个 Windows 清理相关文件定向复核 | **连续三轮 56/56** | `teardown-verified-1.log` 至 `teardown-verified-3.log`；每轮独立通过，不相加为本轮用例数 |
| store 与 P3 宿主清理定向复核 | **连续两轮 30/30**；均无失败、取消或跳过 | `cleanup-accepted-1.log`、`cleanup-accepted-2.log` |
| ASR 与更新通知清理定向复核 | **连续两轮各 22 通过、1 个既有 Windows 跳过**；0 失败/取消 | 同级 `m2clean-483dbf/tests.log`、`m2clean-2acd45/tests.log` |
| 插件确认删除及瞬时目录占用回归 | **3/3**；无失败、取消或跳过 | `plugin-uninstall-verified.log`；默认保留、明确清除、旧代码残留均有断言 |
| 记忆恢复与 OneBot incident 清理定向复核 | **连续两轮 18/18**；均无失败、取消或跳过 | `restore-cleanup-1.log`、`restore-cleanup-2.log` |
| 配置冲突与 store 独立 fixture 清理定向复核 | **连续两轮 27/27**；均无失败、取消或跳过 | `config-store-cleanup-1.log`、`config-store-cleanup-2.log` |
| incident API 清理定向复核 | **连续两轮 1/1**；均无失败、取消或跳过 | `incident-cleanup-1.log`、`incident-cleanup-2.log` |
| 控制台密钥共用清理入口定向复核 | **连续两轮 8/8**；均无失败、取消或跳过 | `console-key-cleanup-1.log`、`console-key-cleanup-2.log` |
| 实际会话写入队列及既有会话存储测试 | **28/28**；均无失败、取消或跳过 | 同级 `sd-20261206/green-related.log`；5 项新增确定性等待测试 |
| 宿主关闭、实际写入队列、时间控制及记忆接入联合复核 | **23/23**；均无失败、取消或跳过 | `shutdown-joint.log`；含新增宿主关闭断言 |
| 源码结构门禁、HTTP 关闭、会话等待及宿主联合复核 | **27/27**；均无失败、取消或跳过 | `shutdown-size-joint.log`；HTTP 正常关闭及两秒强制关闭均有断言 |
| 审计 API 与预算门禁清理定向复核 | **连续两轮 2/2**；均无失败、取消或跳过 | `audit-budget-cleanup-1.log`、`audit-budget-cleanup-2.log`；定向 lint 通过 |
| 基础记忆 Chromium | **1/1** | `browser-accepted-memory-v2.log` |
| 成长审核/流程/迟到响应 Chromium | **7/7**；含 4 项新增迟到写响应场景 | 同级 `memory-v2-late-write-570ec951-67ab-4047-a3ff-bea080bdf4c3/browser-green.log` |
| P3 完整生命周期 Chromium | **2/2**；1280px 与 390px 各一次 | `browser-accepted-memory-v2-p3.log` |
| 工作管理 Chromium | **1/1** | `browser-accepted-memory-v2-work.log` |
| 合成检索回放 | **通过，退出码 0**；外部模型调用 0 | `retrieval-final.json`，详见下表 |

浏览器按最新各组共 11 项通过，不叠加该组旧的 3 项。覆盖生命周期与固化分离、来源/修订、禁提、删除预览取消/提交、
成长补偿回滚、逐条原文审核、跨域发布、个人流程、停用检查、刷新保留及任务批准/对账。
桌面和 390px 下检查无横向溢出；最新三组截图保存在日志根目录的 `browser-accepted-*` 子目录，
成长组的新增迟到写响应证据位于同级 `memory-v2-late-write-570ec951-67ab-4047-a3ff-bea080bdf4c3/`。
冲突测试允许预期 HTTP 409；P3 故意回滚已删版本时允许预期 `REDACTED_VERSION` 503，
不允许其他页面、模块或 QARegistry 错误。此前代理已打开检查相应截图，最终截图另做抽查。

前序运行没有删除或改写为通过：`suite-integration.log` 为 3245 项中的 3184 通过、2 失败、59 跳过，
失败是 `daily-moments` 和 `persona-switch` 的 Windows 清理；`suite-final.log` 为人工中止。
`suite-verified.log` 在代理仍修改规则预约及测试时运行，记录 3310 项中的 3237 通过、14 失败、59 跳过，
包含原一次性规则缺陷、Windows SQLite 长路径及清理失败，不能代表最终源码。
另一次清理复核 `m2clean-d9d7ba/tests.log` 为 29/30，发现 store 重开线程的独立清理钩子；
修复后最终两轮才均为 30/30。上述失败后的通过证据分别列出，不将中途输出当成完整通过。
短路径 `suite-accepted.log` 为 3310 项中的 3248 通过、3 失败、59 跳过：ASR 与更新通知各一处清理钩子，
以及插件明确 purgeData 时未清掉数据。原插件用例独立 10 轮中有 1 轮复现；新增瞬时 ENOTEMPTY 的确定性
注入回归先失败，再为该本地目录删除增加有上限重试。未放宽默认保留数据语义，也没有增加外发重试。
加入目录删除重试后，首次注入测试的业务断言通过，但测试钩子未处理 Node 内部 Buffer 路径，在收尾时报错：
`plugin-uninstall-green.log` 为 0/1，`plugin-uninstall-related.log` 为 216 通过、1 失败、3 跳过。
修正测试钩子且在调用后立即恢复原函数，独立卸载测试才得到上述 3/3；期间 `suite-commit.log`
被精确中止，不作为完整回归结果。修正该钩子后另起的运行使用 `suite-complete.log`。
`suite-complete.log` 实际为 3310 项中的 3249 通过、2 失败、59 跳过；两项均是记忆恢复及
OneBot incident 的 Windows 清理钩子，未发现业务断言失败。仅给这两份测试的清理增加重试，
定向两轮均 18/18 后，再以 `suite-confirmed.log` 记录完整入口结果。
`suite-confirmed.log` 为 3310 项中的 3249 通过、2 失败、59 跳过；本轮发现配置冲突 API 与
store 重开租约的另两处 Windows 清理钩子。修正这两处，并检查 store 中其余独立 fixture 的同类清理；
业务断言与既有跳过保持不变，定向两轮均 27/27，完整入口另存 `suite-reviewed.log`。
`suite-reviewed.log` 为 3310 项中的 3250 通过、1 失败、59 跳过，400.892 秒；唯一失败是
incident API 在 `app.stop()` 后的 Windows `ENOTEMPTY` 清理钩子。只将自有目录删除改为有上限的
异步重试，定向两轮各 1/1 后，以 `suite-sealed.log` 另行记录完整入口结果。
`suite-sealed.log` 为 3310 项中的 3250 通过、1 失败、59 跳过，403.451 秒；唯一失败为
`console-key-endpoints` 共用 boot 清理入口的 `ENOTEMPTY`。该入口改为严格失败的异步有界删除后，
本文件两轮各 8/8；后续完整入口与 lint 分别保存为 `suite-local-final.log`、`lint-local-final.log`。
`suite-local-final.log` 为 3311 项中的 3251 通过、1 失败、59 跳过，354.857 秒；唯一失败是
时间控制集成测试的文件级清理钩子，随后同一路径出现会话异步写入的 `ENOENT`。该轮仍未通过，
不能将业务断言通过替代完整入口通过。新增宿主关闭测试先证实旧 `app.stop()` 未调用/等待会话写入收尾
（`shutdown-drain-red.log`），接入等待后相同断言通过（`shutdown-drain-green.log`）。
实际队列的 5 项测试先因没有 drain 契约全部失败；中间时钟 fixture 未达到节流间隔，出现 2 通过、3 取消，
该调试记录仍保留为同级 `sd-20261206/green-new.log`。明确 fixture 的节流间隔后，最终 5/5、
加既有会话存储用例 28/28，再与宿主停机和记忆接入联合复核 23/23。最终完整入口另存 `suite-drained.log`。
`suite-drained.log` 为 3316 项中的 3256 通过、1 失败、59 跳过，399.837 秒；唯一失败为源码行数门禁，
新增宿主等待使 `app.js` 从 4343 行增至 4344 行。随后将原 HTTP 关闭代码原样提取到
`console/http-shutdown.js`，不放宽行数上限，并补正常关闭和两秒强制关闭断言；包含结构门禁的联合复核
27/27，全量 lint 通过。提取后的完整入口另存 `suite-capped.log`。
`suite-capped.log` 为 3319 项中的 3258 通过、2 失败、59 跳过，395.729 秒；失败是审计 API 的
after 清理及预算门禁测试的进程 exit 清理。后者的业务断言通过，但退出钩子的 `ENOTEMPTY` 使整个文件失败。
将两处清理改为严格失败的异步有界删除，预算测试先等待会话 drain；两轮定向各 2/2 后，完整入口另存
`suite-audit-budget.log`。没有忽略退出错误或降低业务断言。
`suite-audit-budget.log` 在启动阶段发生 V8 NewSpace 内存分配失败，退出码 134，没有可用用例汇总；
随后的全量 lint 也异常退出（-2147483645）。资源诊断发现与本任务无关的另一个 PowerShell 进程约占用
35 GB 专用内存，系统剩余可提交内存随后约 390 MB。未终止该进程，也未降低四并发要求；
指定 Node 的最小探针仍可运行，但最终完整验收需先释放系统内存。该环境故障不记作测试通过或业务断言失败。
用户释放资源并重启执行服务后，可用物理内存约 21 GB、剩余可提交内存约 24 GB；工作树及全部
65 个暂存文件未变。继续使用 Node 22.23.3、SQLite 3.51.3、独立短 TEMP 与并发 4，
完整入口和 lint 另存为 `suite-resumed.log`、`lint-resumed.log`，不重复计算此前已完成的定向验证。
资源恢复后的最终完整运行通过：unit 共 3318 项，3259 通过、0 失败、0 取消、59 个既有跳过，
unit 用时 343.526 秒；随后 prompt/render/scroll/usage 四个脚本全部通过，入口退出码 0，
全量 ESLint 退出码 0。测试后核对全部 59 个改动源码/测试/UI 文件的 SHA-256 清单一致，
没有将运行中修改的源码算作最终通过；其余 6 个文件为说明文档。既有跳过以平台、POSIX/Linux 工具或可选二进制条件为主，
本轮没有新增 skip 条件，不能将这 59 项视为已执行通过。前述失败、中止和环境故障记录继续保留。

## 26 项逐项映射

以下文件均位于 `test/`。“通过”限定为本地合成断言，不等于真实回复质量评分。

| 编号 | 实际断言与入口 | 证据文件与限制 |
| --- | --- | --- |
| 01 | 考试转图片后激活新槽，实际模型输入只包含选中线程 | `memory-v2-topics.test.mjs`；不是自然度盲评 |
| 02 | 明确提及考试恢复原槽，暂停槽不由相似度拉回，歧义要求澄清 | `memory-v2-topics.test.mjs` |
| 03 | 磁盘一致性备份重开，时钟推进 183 天，唯一共同梗返回原事件 ID 和正文；异会话为空 | `memory-v2-store.test.mjs`；为存储/检索回放，无真实模型补写质量结论 |
| 04 | 当前事实与历史有效期分离；通用结构化纠错、撤回及邮件偏好进入实际宿主 | `memory-v2-store.test.mjs`、`memory-v2-conversation-host.test.mjs`、runtime/console；不是任意自然语言解析器 |
| 05 | 澄清或修订后，旧抽取结果受来源顺序、修订与 epoch 阻断 | store、maintenance、maintenance-host、conversation-host |
| 06 | 同昵称两名群成员从实际 OneBot 入口写入相反偏好；更正不覆盖对方 | `memory-v2-ingress-acceptance.test.mjs`；稳定身份绑定 |
| 07 | 私聊标记不进入群候选、模拟、实际生成输入、回复、SSE 或日志 | store、retrieval、retrieval-host、topics、console |
| 08 | assistant 自述与可信工具回执分级，不能认证真实购买或本人偏好 | store、evolution、conversation-host；不保证模型自然语言永不幻觉 |
| 09 | 读取、候选、注入与确认表达分开；重复检索/表达不强化，明确完整确认才强化并按源去重 | `memory-v2-association.test.mjs`、store、maintenance；只认完整规范化内容，无法证明的改述不计表达 |
| 10 | 禁主动提仍允许明确追问；彻底删除清理来源及后代，旧生成与重放不可恢复 | store、console、restore、association、fiction-races |
| 11 | 单群刷屏不足以改变核心身份；补偿回滚使旧习惯退出生成，UI 可操作 | evolution、evolution-host；两组 P3 Chromium |
| 12 | 无关旧事与“今天好累”、倾诉/问题焦点、弱或冲突线索时自动选择零条 | association、retrieval、store；没有自然度盲评 |
| 13 | 删除唯一成长证据撤销描述；多证据重算；历史正文擦除，回滚拒绝复活 | evolution、evolution-host、restore；P3 Chromium |
| 14 | 群间仅发布逐项原文审查的通用经验，默认关闭；范围变更使迟到确认失效 | evolution、evolution-host；P3 Chromium；语义隐私审核质量仍未实测 |
| 15 | 设定、共同虚构与真实回执不互证；群内分别同意后进入明确标注的虚构上下文，退出失效 | `memory-v2-conversation-host.test.mjs`、`memory-v2-fiction-races.test.mjs`；发送途中删除不能重建正文；混合批次逐条重验普通来源，并绑定派生回复血缘 |
| 16 | “先不聊/算了忘了吧”不删库；明确且有权的删除才清理 | topics、runtime、console、conversation-host |
| 17 | 同簇三个碎片按簇竞争，空簇以独立 ID 区分；最多两簇且不重复注入 | store、retrieval、association、maintenance |
| 18 | 抽取、编码、生成、队列及已发送回执落库途中删除均受旧票据约束；旧备份重放删除权威 | restore、retrieval-host、console、maintenance-host、temporary-races、fiction-races、association |
| 19 | 改收件人、正文、附件或资源版本后旧批准失效，适配器外写次数为零 | `memory-v2-work.test.mjs`、work-host、work-http |
| 20 | 同一长邮件任务前有考试旧槽、完成前有图片新槽；仅本人私聊交付，原始邮件不入前台历史；完成不抢新槽，明确恢复旧槽 | `memory-v2-work-http.test.mjs`；无重启/恢复前重启两分支均覆盖，不再以分离组件测试代替联合回放 |
| 21 | 删除预览冻结未完提醒；取消或主动提供新脱敏正文继续；原调度身份与投递栅栏不变 | `memory-v2-cases-21-24.test.mjs`、runtime/console/restore；同时回滚合成记忆、消息账本与调度文件，保留最新独立删除权威 |
| 22 | 回环假邮件服务已接受 POST 后、子进程写回执前真实强杀；重启先对账，服务仅一次 POST | `memory-v2-case22.test.mjs`、`helpers/memory-v2-case22-worker.mjs`；未知保持阻塞，权威未发需新的有效批准；不是供应商 exactly-once、整机断电或全部账本同时回滚证明 |
| 23 | 同宿主原调度器提醒无需独立推理；跨文件分析只读取委托文件，在隔离上下文调用允许工具，前台仅获核验卡片/产物引用 | `memory-v2-case23.test.mjs`；两路径核对同一可信所有者、调用者、来源与目标权限 |
| 24 | 群友无权读主人邮箱；主人明确群请求经双范围授权仅交付本人私聊；在途/排队撤权、换账号、异常与未知发送安全停止 | `memory-v2-cases-21-24.test.mjs`、console/runtime；群仅返回状态，不含邮件标题/发件人/正文 |
| 25 | 时间、话题、事件、工具、状态触发两次不重复结算；跨时区/DST、过期、未送达及状态边界有回放 | work、work-host、`memory-v2-case25-host.test.mjs`；普通邮件摘要复用规则；事件只接受 ID，受信适配器核验后排队，重启恢复再核验；缺适配器明确拒绝 |
| 26 | 逐项关闭总模块、自动联想、FTS/向量、成长/跨域/流程、工作/项目/触发/执行器；权限、禁记、删除与预算异常失败关闭 | `memory-v2-case26.test.mjs`；故障话题只用当前发送者一条核验消息；已有确定性提醒继续，未知外发不自动重试，隔离执行器关闭不领取任务 |

## 本轮发现并修复的实际缺口

1. 临时消息的模型等待与发送排队没有完整保留原账号/运行许可。新增 generation、epoch、账号、授权、signal
   及最终 `beforeSend` 复核，停用/撤权后连错误通知也阻断；catch-up 不推理。内存去重仅存范围绑定 ID，
   上限 2048 条、TTL 15 分钟，不落盘正文或临时回执；未知投递的同一实时事件不重试。
2. 共同虚构在传输途中删除后，迟到回执可能重建来源。投影前重新核验旧轮；回复绑定加载的原始证据血缘，
   删除清理机器人回复及后代，恢复旧备份仍重放。自身投影只精确推进本轮票据，不接受无关 epoch。
3. 自动联想此前缺少宿主表达工作流。现已接入核验线索、两簇/400 字符上限、候选/注入/表达/跳过记账，
   表达冷却 24 小时、跳过冷却 5 分钟，不强化稳定度；发送回执不明不记表达。
4. 崩溃恢复后 `work_executions` 可能仍为 `dispatching_external`。恢复与对账现在同步实际尝试账本状态。
5. 普通邮件摘要未共用前瞻工具规则，事件缺少可信宿主入口。现共用校验/重授权/结算，并接入 ID-only
   `event.observe`；适配器缺失、过期、撤权及事件变更均拒绝。
6. 可选话题/成长故障曾中止普通聊天或可能复用旧上下文。话题只回退核验的当前消息；损坏成长不注入旧快照。
   隔离执行器停用在领取前阻断，软触发停用仍允许原调度器已有确定性提醒。
7. 工作控制台新增任务、步骤、批准指纹、对账、项目/前瞻、六类用量、两类预算与检索开关；
   来源切换使迟到响应失效，私人结果正文不进入群来源页面。
8. 最终复核发现普通消息和虚构消息混合时，虚构分支曾直接采用普通 ChatStore entry。
   新轮次即使 epoch 正确也可能带入已删除旧正文。新增 4 项先验证失败，再统一从当前范围、主体、
   类型和禁记策略允许的原事件重建输入，清除未核验引用/媒体/昵称；普通证据同时加入回复血缘。
   有效场景、关闭场景、虚构来源缺失及普通证据派生删除均有断言；修复后 fiction-races 为 15/15。
9. 普通邮件摘要读取失败或结果无效曾留下 pending 规则预约，使 once 规则永久占额。
   现按调用独立释放失败的只读预约，启动时恢复孤立普通预约，同时保留 executor 步骤与未知外发。
   4 项新增断言先失败，修复后 case25-host/work-host/work/work-http 共 63 项通过；含并发预约隔离和未知外发不释放、不重试。
10. P3 已提交写操作的迟到成功/异常曾在切换范围后覆盖新页面反馈并触发刷新。
    操作、来源删除及设置保存现在复核原请求票据；4 项操作/删除 × 成功/失败回归先失败后通过，
    并检查原范围的写入仍完成、没有额外取消或重试。相应 Chromium 7/7、UI 五组 44/44 通过。
11. 宿主关闭没有等待会话文件的在途异步写入，时间控制测试清理后仍可能有 mkdir/writeFile/临时文件删除。
    `SessionRegistry.drain()` 现跟踪真实 Promise，覆盖 dirty 后继写入与失效/失败快照清理；
    宿主停止生产者、结束 HTTP 连接后等待 drain，再释放记账、数据库和实例锁。保留 finish 同步最终态及世代防回滚语义。
    5 项队列等待断言及 1 项宿主关闭断言先失败后通过，联合复核 23/23；测试目录清理仍采用严格失败的有界异步删除。

提示词段头清洗覆盖临时消息及新增联想/学习/虚构数据段，含简繁体、方括号变体和零宽字符路径。
既有 `imagegen-api`、`review-2026-10-04`、`daily-moments`、`persona-switch`、`store`、P3 console、ASR、更新通知、记忆恢复、OneBot incident、配置冲突、incident API 及控制台密钥端点，以及
时间控制测试、审计 API、预算门禁、`local/game-sim`、`local/game-drive` 的 Windows `ENOTEMPTY`
仅修复自有临时目录收尾，保留业务断言；用例没有为获得通过而跳过或放宽断言。
case26 假模型的 `finish({})` 缺少必填 `summary` 已修为有效合成回执，未改模型调用次数断言。

## 合成检索测量

运行 `scripts/memory-v2-replay.mjs`，分词版本 `nfkc-cjk-1-2-3-unicode61-v1`。
同一批 5 个目标簇、2 条同簇碎片、2 个歧义簇、32 条异范围干扰；11 个明确查询、6 个无关查询、1 个歧义查询。
每配置重复 25 遍，450 次计时，四配置共 1800 次。重复计时不扩大语义样本量。

| 配置 | 明确 Top-1 簇 | 无关误注入 | 歧义误注入 | 越界/重复簇 | P50/P95（ms） |
| --- | ---: | ---: | ---: | ---: | ---: |
| disabled | 0/11 | 0/6 | 0/1 | 0/0 | 0.001/0.002 |
| keyword（完整子串，无自动歧义门槛） | 2/11 | 0/6 | 1/1 | 0/0 | 2.466/4.923 |
| hybrid（FTS、别名/标签、簇级 RRF） | 9/11 | 0/6 | 0/1 | 0/0 | 5.518/10.744 |
| hybrid-synthetic-vector | 11/11 | 0/6 | 0/1 | 0/0 | 10.919/19.304 |

向量使用手写映射 `in-process-synthetic/replay-v1`。450 次查询只编码 18 次，其他遍复用缓存；
加补建及 epoch 探针总计 20 次进程内适配器调用，外部模型调用 0。脚本同时断言模拟零写入、
缓存 epoch 失效、删除后旧票据拒绝与关闭 FTS/向量后的词面回退。
计时含本地 SQL、核验、排名及适配器/缓存，不含供应商网络；当时另有本地回归运行，不是隔离性能基准。
11/11 是预设微型样本的接口与排序证据，不能当成真实 embedding 召回质量。

## 阶段判断与未完成事项

| 阶段 | 当前本地判断 |
| --- | --- |
| P1 | 已启用基础链路及其安全边界有合成宿主证据：身份、禁记、修订/固定、话题、精确检索、可靠提醒、双范围授权与删除；未注入适配器的外发能力明确拒绝。总开关仍默认关闭。 |
| P2 | 混合检索、明确 recall、自动表达、项目/五类触发、隔离工作、批准/对账、预算分账及跨月恢复均有断言。生产模型、实际缓存输入占比、每百轮成本与大库性能尚未验证，不能宣称完整质量/运营验收。 |
| P3 | 成长、程序性学习、受限跨域、共同虚构及管理回放已接入，开关缺省关闭；关闭/恢复与基础路径均有回归。26 项工程场景有映射，仍未完成原设计要求的自然度盲评和真实隐私语义审核质量评价。 |

剩余边界：

- 不额外调用真实模型，所以没有真实接话/克制/连续性/角色一致性盲评、真实语义质量、缓存输入占比或供应商成本。
  有限话题剧本不能转成总体话题恢复准确率；模拟用量只证明预算预留、结算、去重与分类。
- 向量为授权范围内精确余弦，尚非 ANN；词面集合与来源逐行校验仍需大库容量和并发测量。
- 别名/标签为受信内部写入，没有自动抽取或管理编辑 UI；自然语言事实入口仍是明确结构化命令。
- 事件、邮件、文件及其他外部工具由宿主注入；测试适配器通过不代表真实供应商、凭据或投递能力已经配置。
- 临时事件去重只在内存中，重启后不保留；无法承诺跨重启 exactly-once。
- 删除不能撤回已送达副本、保证供应商缓存清除或物理擦除旧磁盘；独立删除权威必须保持最新，不能与旧快照同时回滚。
- 普通 ops 备份尚未自动包含数据目录旁的三类独立删除权威；没有部署机全套备份/恢复、整机断电或生产健康证据。
  已接受外发的全套账本一起回滚不在强杀测试承诺内，未知结果须对账。
- 管理页基础删除默认取消关联提醒；显式脱敏继续通过聊天命令或认证接口完成，尚无脱敏正文编辑表单。
- 本机 Node 22 SQLite 的合成路径探针中，251 字符的 journal 文件路径成功，252 字符开始无法打开；
  最终全量回归采用短 TEMP/TMP，避免日志根目录叠加 fixture 超过限制。不能将短路径下通过外推为任意 Windows 长路径可用。

## 可重复运行命令

仅运行自包含合成测试，不启动现有实例或加载现有配置。将指定 Node 目录置于 PATH 首位，
确保 Playwright 启动的子服务也使用 `v22.23.3`。每组分配独立、较短的 TEMP/TMP 和浏览器输出目录，
不要把 TEMP 层层嵌入带完整 UUID 的日志根目录；浏览器输出与日志可以单独保存在长路径。

```powershell
$node = 'C:\Users\QiuNan\AppData\Local\Temp\qq-agent-node-22.23.3\node.exe'
$env:PATH = "$(Split-Path $node);$env:PATH"
$env:QQ_AGENT_SKIP_NETWORK_PROBES = '1'
$env:QQ_AGENT_SKIP_INDEX_WARM = '1'
$env:QQ_AGENT_TEST_CONCURRENCY = '4'
$files = Get-ChildItem test/memory-v2-*.test.mjs | Sort-Object Name | ForEach-Object FullName
& $node --test --test-concurrency=1 @files test/prompt-safety.test.mjs
& $node node_modules/eslint/bin/eslint.js .
& $node scripts/test-suite.mjs
& $node scripts/test-suite.mjs local
& $node scripts/memory-v2-replay.mjs

$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = 'C:\Users\QiuNan\AppData\Local\ms-playwright\chromium-1248\chrome-win64\chrome.exe'
$env:E2E_PORT = '33447'
& $node node_modules/@playwright/test/cli.js test --config test/memory-v2.playwright.config.mjs
$env:E2E_PORT = '33448'
& $node node_modules/@playwright/test/cli.js test --config test/memory-v2-evolution.playwright.config.mjs
$env:E2E_PORT = '33449'
& $node node_modules/@playwright/test/cli.js test --config test/memory-v2-p3.playwright.config.mjs
$env:E2E_PORT = '33450'
& $node node_modules/@playwright/test/cli.js test --config test/memory-v2-work.playwright.config.mjs
git diff --check
```

`scripts/test-suite.mjs` 默认覆盖全部 unit 及 prompt/render/scroll/usage 四个脚本；`local` 是独立的 11 个脚本。
全量使用入口既有默认并发 4；记忆专项仍用 `--test-concurrency=1`，两组 TEMP/TMP 相互独立。
UI 修改还需按 [UI-SMOKE](UI-SMOKE.md) 检查真模块、布局与事件；浏览器合成流程不替代真实环境发布验收。
