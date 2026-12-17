# 记忆 v2 P2：项目、前瞻与隔离工作

本说明对应 `src/memory-v2/work*.js`，落实设计第 7、8、10、12 节中的工作能力。
基础记忆的操作与恢复见 [MEMORY_V2_OPERATIONS.md](MEMORY_V2_OPERATIONS.md)，六类用量账本见
[MEMORY_V2_MAINTENANCE.md](MEMORY_V2_MAINTENANCE.md)。本次只运行空临时库、合成身份、模拟
QQ/邮件/模型和回环 HTTP；没有生产访问、真实外发、推送或部署。UI 和其他 P2/P3 能力由各自模块负责，
本文不代表整个记忆 v2 已验收。

## 默认值与生命周期

```json
{
  "memoryV2": {
    "enabled": false,
    "graduated": false,
    "work": {
      "enabled": false,
      "projectsEnabled": true,
      "triggersEnabled": true,
      "executorEnabled": true,
      "maxRunMs": 120000
    }
  }
}
```

只有父模块与 `work.enabled` 同时启用才执行工作。三个子能力开关只在此前提下生效。
`graduated` 仍由记忆模块管理，不会因为启用工作而改变。配置只接受上述 work 字段；开关必须是布尔值，
`maxRunMs` 必须为 1000–600000 的整数。关闭项目或前瞻后，已经独立持久化的普通确定性任务仍可执行；
依赖前瞻的模型/工具任务及隔离任务分别受对应开关约束；此前已提交到原调度器的确定性时间提示继续。

从未启用 work 时，不创建 `work_*` 表或 work 删除清单。停用会废弃租约代数并中止消费者，
不删除任务、项目、回执、批准或预算记录。已有数据可以通过已认证管理接口检查、取消、删除和对账。
在途传输是否能立即中止取决于适配器；迟到结果不能越过停用、删除、取消或租约检查提交。

工作模块不拥有定时器。原 `Orchestrator.fireDueReminders()` 通过记忆宿主恢复桥接、处理持久队列，
`ReminderStore.due()` 是唯一时间到期选择器。原提醒循环停止或 `reminders.enabled=false` 时，
自动工作消费也停止；管理接口可以显式运行已入队实例。控制台宿主始终检查当前机器人账号、运行模式、
暂停状态、来源与目标白名单及活动时段。

## 项目与五种触发

项目按机器人账号、会话、所有者隔离，维护目标、进度、正式决策、待办和资源引用。
变更需要真实委托来源及 `expectedRevision`；同一或更旧来源不能覆盖较新的变更。
正式决策另有按键递增的版本和替代关系，进度摘要不能覆盖决策。
归档项目退出活跃列表，仍可通过 ID 或所属模块的按名查找读取；同名多项返回歧义。
资源引用在登记和使用时重新核对当前所有者、访问权与版本，不把已保存的引用视为访问许可。

| 触发 | 当前入口及限制 | 实例去重依据 |
| --- | --- | --- |
| 时间 | 原提醒调度器；UTC 毫秒、IANA 时区，首次最多 30 天；支持 daily/weekly/cron 本地日历规则 | 调度器持久化的 occurrence ID |
| 话题 | 真实入站来源及有效话题路由；受限文字匹配，不把引用、歧义、暂停或噪声路由当成新进入 | 真实来源事件 ID |
| 事件 | 宿主或认证管理动作 `event.observe` 只提交事件 ID，由 `resolveEvent` 核验账号、所有者、会话、事件及有效期；排队与重启后重验 | 事件源及外部事件 ID |
| 工具 | 普通邮件摘要、直达与隔离工作共用调用前规则；`validateRule`、`applyRules` 后重新校验最终参数与权限 | 本次调用或运行及步骤的稳定键 |
| 状态 | 项目待办从非零变为零；重复查询或旧项目版本不触发 | 项目 ID 与变更版本 |

事件条件只允许指定字段的相等比较，状态条件只允许 `pendingItems becomes 0`。
不执行条件脚本。事件源没有默认网络订阅或轮询器；未注入核验适配器时明确拒绝该路径。
项目文件、日历及其他业务资源同样需要宿主适配器。

动作包括 `hint`、`dispatch`、`rule`；模糊话题只能产生提示，规则动作只能挂在工具触发上。
每条前瞻支持 `once`、`each`、`cooldown`、次数上限和过期时间。命中只产生 pending 实例，
必须取得工具/投递回执才结算，模型声称“做完了”无效。提示也走相同的投递权限与 effects 账本。
普通邮件摘要读取失败或结果无效时，仅将本次规则预约标为失败并释放额度；
启动时回收中断遗留的普通只读预约，保留已关联 executor 步骤的预约和全部未知外发状态，不自动重试外写。

时间策略 `missed` 默认为 `run`，迟到后仍处理原实例；`skip` 只跳过尚未开始且超过 `graceMs`
的实例，默认宽限 12 小时。一旦实例已开始、等待批准或外发待核对，就不能按迟到策略跳到新一期。
原提醒的通用 12 小时过期和启动周期校正不推进 work 项。周期重复由原调度器计算下一次本地时间，
不增加第二个计时器，也不补发所有错过的历史周期。

## 委托、批准与结果

聊天只提供受限 `dispatch_task` 工具，后端从当前真实来源补全调用者、所有者和来源范围。
模型不能传入 `actorId`、`ownerId`、`sourceId`、任意 `deliveryScope` 或话题槽凭据。
`delivery` 只接受 `here` 或发起者的 `private`。入队回执仅包含任务 ID 和状态，不表示已经完成。

直达任务执行已经明确的步骤，不调用模型。隔离任务只加载 `allowedTools`，没有聊天历史、人格、
供应商会话或任意工具；每次最多 8 轮、每轮 4 个调用，直接任务最多 16 步。
含点号等供应商不接受字符的工具名映射成稳定别名，执行时还原并再次检查白名单。
模型调用使用现有 API 适配器，设置私密上下文、`store:false`、移除显式缓存键并禁止自动模型回退。

隔离任务持久化经过验证的工具计划与最终动作参数，以便批准后精确续跑。
包括附件业务 `key` 在内的参数按结构保存；密钥、令牌、认证头和值形态凭据仍会被拒绝。
原始工具返回和完整模型转录留在本轮内存，原始数据最大 24000 字符；没有明文原始载荷续跑表。
重启后已完成的读取只回放核验回执，不重新读取私密正文；需要原始数据继续推理的业务须显式重新委托，
不能靠重试旧读取补回上下文。最终外发正文是待审批动作参数，可能按业务需要持久保存；
适配器应只返回最少必要摘要，不能把原始传输包塞进回执。

L0 读取和 L1 委托写入仍需通过权限策略，L2 外部动作还需单次批准。
批准请求沿用 `requestCliApproval()` 和现有控制台批准队列，预览列明所有者、调用者、来源、
投递范围、资源版本、工具版本、最终参数和指纹。为避免共享日志脱敏器误抹普通业务字段，
最终参数在预览中表示为递归字段对；全局凭据检查没有放宽。
预览超过原队列 8192 字节上限时拒绝批准，不截掉内容后放行。

批准绑定任务、实例、步骤、最终内容、接收人、附件引用/版本、来源与目标范围及所有者。
明确拒绝、超时、权限/账号/所有者变化、工具或资源版本变化、取消、停用和参数变化都会阻断执行。
宿主默认批准有效期最多 60 秒；队列决定并不直接外发，持久批准与步骤外发中状态在同一事务消费。
等待批准及预算不足不耗尽执行重试次数。确认“未发送”的 L2 步骤必须重新批准。

只有完成步骤的核验回执能生成结果：摘要上限 400 字符，最多四条回执，每条最多两个产物引用。
这是一项字符限制，不宣称精确为 200 Token。模型结束语不能证明额外动作成功。
结果再次核对所有者、权限、来源与投递 epoch；指定私聊交付时，来源群只得到状态，不能读取结果正文。
完成只释放宿主签发的当前任务句柄，旧任务和持久化的槽 ID 不能改变后来话题。

## 宿主适配器契约

`createApp({ memoryV2Adapters: { authorize, readMail, work } })` 复用现有宿主入口。
work 可以注入 `authorize`、`verifyOwner`、`canRun`、`tools`、`resolveResource`、`resolveEvent`、
`complete` 和 `requestApproval`。它们是受信宿主代码，不能来自模型参数或普通配置。
默认资源所有者必须是当前发起者及已配置的主人；权限缺失或异常均拒绝。
默认仅有确定性 `work.notify`，注入 `readMail` 后才有受限 `mail.read`。
`mail.send` 等外发工具没有自动接通，测试中的外发适配器全部为合成实现。

| 适配器/字段 | 输入与返回要求 |
| --- | --- |
| `authorize` | 同步检查 `{context,ownerId,callerId,origin,destination,resource,action,risk,parameters,phase}`；`phase` 区分调用与投递，严格返回 `true` 才允许 |
| `verifyOwner` | 同步核验 `{context,ownerId,resource}`，不能仅信模型给的姓名或引用 |
| 工具定义 | `risk` 为 L0/L1/L2，`version` 为稳定字符串；提供 `validate`、`resolve`、`execute`，可含描述、JSON Schema、`verify`、`deterministic` |
| `validate(args)` | 同步、确定性地返回最终受限参数；拒绝额外身份、凭据、任意脚本或越界资源 |
| `resolve` | 同步接收 `{context,ownerId,args,destination}`，返回 `{ownerId,resource,action,private,revision}`；业务资源及版本必须指向最终动作 |
| `execute` | 接收 `{args,context,ownerId,destination,idemKey,beforeCall,signal}`；在真正网络/文件动作之前，以及内部排队或 await 之后调用 `beforeCall()`；不得内部盲重试 |
| 执行返回 | `{receipt:{id,summary?,artifacts?:[{ref,revision}]},data?,usage?}`；ID 必须非空；外部写只有确认成功才能返回回执，明确未执行的失败可标 `error.outcome='failed'`，其余保守待核对 |
| `resolveResource` | 同步核验 `{context,ref,revision}`，返回匹配的 `{verified:true,ownerId,ref,revision}`；不匹配即 `RESOURCE_CHANGED` |
| `resolveEvent` | 同步接收 `{context,eventId}`，返回经验证的 `{verified:true,id,botId,scopeId,ownerId,source,eventType,fields,expiresAt?}` |

默认邮件读取最多取 20 项，每项有界摘要，并共用 P1 的广告筛选规则。
读取本身不能授权标已读、移动、删除、换收件人或发邮件。
自定义 `verify` 同步返回严格 `true` 才承认回执。没有外部幂等支持时，不承诺绝对只执行一次；
模块提供的是本地去重、最终检查和不确定结果停止重试。

## 管理 API

全部路径挂在原控制台认证路由，管理选择器为 `{scopeId,actorId}`。
这些选择器仅供已认证管理员查看指定身份，不能作为模型工具权限。

| 路径 | 操作 |
| --- | --- |
| `GET /api/memory-v2/status` | `work` 运行状态、schema、pending、待核对计数；`resources.workloads` 分账 |
| `POST /api/memory-v2/work/records` | 指定范围的任务、运行、待批准步骤、前瞻和活跃项目；冻结时去除正文 |
| `POST /api/memory-v2/work/operate` | `{scopeId,actorId,action,input,confirm:true}`；修改操作要求明确确认 |
| `POST /api/memory-v2/work/forget/plan` | 确认后预览 `roots:[{type:'project'|'task'|'prospective',id}]`，立即冻结范围 |
| `POST /api/memory-v2/work/forget/commit` | 提交 `{planId,epoch,taskAction:'cancel'|'keep_minimal',minimal?,confirm:true}` |
| `POST /api/memory-v2/work/forget/cancel` | 取消尚未提交的同版本预览，旧在途租约仍然无效 |

`operate.action` 支持 `inspect`，`project.create/revise/decide/item/resource/get/resources`，
`prospective.create/status`，`task.dispatch/run/cancel/result/approve/reconcile`，`event.observe`。
项目变更传 `projectId`、`expectedRevision`、`sourceId`，正式决策另传 `key`、`expectedVersion`。
实例使用 `runId`，批准使用 `runId`、`stepKey`、`fingerprint`，对账使用 `stepId` 和
`outcome:'sent'|'not_sent'|'unknown'`；`sent` 另需核实后的回执。
请求批准后，在原 `/api/antigravity-cli/approvals` 队列给出决定，不存在直接传布尔值绕过队列的 work 接口。
`event.observe` 仅接受 `input: {eventId}`，不能提交事件正文或自行声明已核验；
必须由宿主注入的适配器解析并核验，缺少适配器时明确拒绝事件订阅和观察。

## 租约、对账与预算

工作状态分为 task 定义、run 实例、step 动作、execution 尝试。
来源委托与实例键具有唯一约束，`BEGIN IMMEDIATE` 原子领取租约；独立连接争用时仅一个成功。
租约有 heartbeat、代数和期限。每次步骤调用、实际传输边界和结果提交重查租约、取消、删除、权限、
资源及投递范围。网络不在 SQLite 事务里等待。

外发先记录步骤 `dispatching_external` 并消费批准，再使用原 `EffectLedger`。
崩溃、超时或缺回执进入 `needs_reconcile`，重启和再次点击运行均不会重发未知动作。
确认 `sent` 复用回执，确认 `not_sent` 才允许按权限和新批准重试，`unknown` 保持停止。
一项实例有多个未决步骤时，必须逐项核对完毕才能恢复。
对账先提交 effect 决定，再投影工作状态；调度文件恢复失败可在重启后根据持久决定补齐，
继续同一个 occurrence，不生成新副本。已取消、过期或因删除暂停的任务不会被对账重新打开。

取消时，在途外发步骤立即公开为待核对；最终外部结果可能已发生，迟到回执不能复活任务。
取消不等于撤回，也不能证明在途动作没有执行。

复用 `ResourceLedger` 六类账本。隔离推理记入 `executor`，含模型开销的直接工具记入 `direct`，
确定性操作只记录本地零 Token 调用，不因模型额度耗尽阻塞提醒、取消或删除。
API 文本与向量限额取 `memoryV2.maintenance.dailyCaps`，按 UTC 天、工作类型、供应商和模型预留；缺预算桶或额度不足时保留队列。AGY / Codex CLI 的 Token 额度交给各自上游控制，本地仍记录已知用量和未知预留，已有预留不阻止 CLI 工作；超时、并发和权限约束照常生效。本地上限设为零不会暂停 CLI 工作，暂停请使用模块运行开关。
结算使用真实 `input/cached/output/embeddings`，缓存输入是总输入的子集，不能重复计费。
API 返回的实际模型别名进入实际用量，原请求模型仍保留为准入来源，不能靠改别名绕过限额。
未知/非法用量或记账失败保留预留，不当作零用量，也不因此重试已接受的动作。
迟到响应只补记实际用量，不能提交已经失效的结果；调用前已确定未使用的预留可以释放。

## 删除、迁移与回退

work 使用记忆库内独立版本的 `work_*` 表，当前 `WORK_SCHEMA_VERSION=1`，不修改 P1 的 `user_version`。
首次启用才建表，重复打开不重新建表，较新或不兼容版本拒绝打开，不做隐式降级。
表组包括项目/历史/决策/待办/资源、前瞻/实例/状态、任务/运行/工具计划/步骤/尝试/批准，以及血缘和删除预览。
所有外键依赖和跨表业务引用由本模块维护；P1/P3 不直接遍历这些表。

数据目录 `D` 对应：

- `D/memory-v2/memory.sqlite`：work 表与原记忆表共用文件。
- `D/reminders.json`：唯一调度文件，保存 work 任务及 occurrence 引用，不保存任务业务正文。
- `D/messages.sqlite`：原 effects 与发送账本；保留跨库投递证据。
- `D` 字符串追加 `.memory-v2-deletions-work/`：work 独立的 ID-only 删除清单，须与基础及 P3 清单分别保留最新版本。

P1 删除通过窄接口建立持久的关联 work 计划，重启后可按来源 memory ID 和 epoch 找回，
不依赖 P3 启用或浏览器保存票据。删除闭包使用已访问集合遍历项目/任务/前瞻的循环引用。
预览先冻结共享来源范围，立即废弃旧工作；提交清除项目历史、决策、规则、步骤参数、模型计划、批准及结果，
取消调度。无关任务只在重新核验来源后换用新 epoch，旧在途执行器仍不能提交。

`keep_minimal` 要逐项传 `[{taskId,text}]`，仅保留新指定的短提醒内容及原调度身份。
原邮件/文件参数、项目、来源、批准、结果和旧前瞻关系全部清掉。
有待核对外发时拒绝保留，须先核对或明确取消。journal 先提交，随后本地删除失败仍保持隔离；
恢复早于删除的快照会取消旧任务，不从旧数据重建已删除的正文。

恢复时停止写入与消费者，保留记忆库、调度文件、effects/outbox、配置以及所有最新删除清单。
在独立目录、禁用传输的夹具中打开恢复副本，先重放清单，再核对每个 occurrence、回执及未知动作。
单个 SQLite 在线备份不是跨库和 JSON 的原子备份；普通数据目录备份尚不自动包含旁边的独立删除清单。
旧快照不能与同年代旧清单一起覆盖删除权威，也不能清空 effects 来解除阻塞。
磁盘物理擦除、旧备份到期、供应商缓存删除和外部已送达副本仍属独立清理事项。

回退优先关闭 `memoryV2.work.enabled`，保留基础记忆及原提醒；必要时关闭父模块。
没有 down migration，不删表、不降版本，也不回放旧模型会话。
代码回退必须保留识别 `memoryV2.workTaskId`、删除清单、epoch 和未知外发的宿主栅栏，
不支持直接运行无法理解这些标记的旧代码。

## 本地验证与边界

2026-12-05 已使用 `.nvmrc` 指定的 Node 22.23.3 / SQLite 3.51.3，在 Windows x64 的独立空库中验证。
覆盖域模型、真实认证路由与单次批准队列，以及完整 `createApp()`、OneBot 入站和回环 HTTP 组合。
长邮件/新话题/重启联合回放、接受邮件后子进程强杀、两类工作路径、五类触发宿主及故障降级均有独立测试。
工作管理页面还经过真实 Chromium 桌面与 390px 回放。最终命令、准确计数、日志和未验收项统一记录在
[MEMORY_V2_VERIFICATION.md](MEMORY_V2_VERIFICATION.md)，不沿用早期 Node 26 的阶段计数。

```sh
node --test test/memory-v2-work.test.mjs test/memory-v2-work-host.test.mjs test/memory-v2-work-http.test.mjs test/reminders.test.mjs test/reminder-repeat.test.mjs
npx eslint src/memory-v2/work*.js test/memory-v2-work*.test.mjs src/core/reminders.js src/memory-v2/index.js src/memory-v2/routes.js src/console/app.js
```

关键断言包括五种触发重复回放、跨时区和过期、双连接租约、外部接受后丢回执、取消/删除中外发、
单次批准拒绝/过期/参数变更、私有数据不进群生成或存档、项目禁记、删除冻结期间对账、
批准后重启精确续跑、旧快照删除重放、
budget/heartbeat/超时及迟到用量结算。所有外部调用均模拟；不代表真实邮箱、日历、文件写入或生产恢复已经验证。
工作管理页已提供任务/步骤、批准指纹、对账、项目/前瞻、六类用量、预算及检索运行开关。
仍没有自然语言日期澄清、任意条件脚本、通用外部事件网络订阅或加密原始载荷续跑。
未知外部结果需要操作人核验，不能用缺少回执来证明“未发送”。
