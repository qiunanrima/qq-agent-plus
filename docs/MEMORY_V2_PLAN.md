# 记忆 v2 本地实施计划

基线为 codex/remove-memory 的 a559a15。只使用空临时库和模拟投递。禁止恢复旧模块、推送或部署。

1. 追踪私聊、群聊、提醒以及日志和模型上下文，记录接入点及持久化风险。
2. P1 打通设计第 14.2 节的两条链路。先验证隔离、修订、删除和未知投递保护，再接入聊天和控制台。
3. P2 加入检索、项目、触发器和隔离执行，验证并发删除、跨月恢复与无向量运行。
4. P3 加入可回滚的成长、流程学习和只读模拟，实验默认关闭。
5. 按设计第 13 节逐项记录真实测试结果，完成恢复演练、前端冒烟和成本对照。未测项保持待验。

## 接入核查（a559a15）

- 私聊和群聊经 src/console/app.js 的 handleOneBotEvent 按会话串行进入 ingestOneBotEvent，再到 ingestMessage。群屏蔽及白名单校验已在入库前。其后的富化、appendIncoming、appendSelf 和消息回显均须考虑免记。只在 v2 库过滤会让原文留在聊天历史。
- 现有 chatKey 区分 private 和 group。新记录还须附上已验证的机器人账号及发送人。引用内容和昵称不能用作授权身份。
- 现有 ReminderStore 负责 reminders.json，Orchestrator.fireDueReminders 是唯一计时入口。幂等键沿用 reminderId 和 occurrenceId。其 effects.begin 的 review 分支已停止重发。回放应独立验证周期跳过不会记为本期送达。
- fireDueReminders 的过期和顺延日志会输出提醒文本片段。敏感任务需覆盖这些日志和旧历史窗口。
- 当前开发机 Node v26.4.0 的内存 SQLite 为 3.53.2，FTS5 建表成功。仓库 .nvmrc 指定 22.23.3；此前检查不构成目标版本兼容或恢复证明。
