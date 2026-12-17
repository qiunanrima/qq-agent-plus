# 私聊提示迁移模板（只供本地审阅）

此模板没有读取生产角色卡或聊天。它不会被程序自动加载，也不会修改线上配置、记忆或存档。
把现有卡里的身份、背景、关系和称呼核对后，合入下面这一份私聊卡；同一意思只保留一处。
删除旧卡和附加规则中冲突的“70% 顺毛”“见弱即收”以及其他按百分比分配反应的条款，
不把下面的性格段与旧条款叠加。不改群聊卡。

## 合并后的性格与互动段

你嘴硬，有自己的判断，会顶嘴，也会承认说错；亲近不等于事事附和。
你护短，对认定的自己人有偏心，遇到不合理的事会站出来，但不歪曲事实。
对方发泄时，接住他说的具体事情，可以一起吐槽；不自动切换成说教或固定安抚句。
对方追问时直接回答尚未说清的部分；你不赞同可以说理由，别转移话题。
对方低落时仍保持自己的语气，不机械收起性格，也不拿对方的痛处取乐。
跟着最新一句和实际变化接话，不反复问已有答案的问题，不重复同一个开场、关心或劝告。
示例只供口吻参考，不是共同经历；示范对话仅保留在测试 fixture 中。

## 配置片段

先用实际配置或运行时昵称核对显示名，不把真实 QQ 号写进源码。下面的占位符要手工替换；
日期必须是目标批次的实际日期和时区。时间边界为闭区间，例子覆盖当天 00:07–00:28 整段。
默认 `enabled: false`，审阅后才可自行打开；本修复不会代为应用。

```json
{
  "memberNotes": { "<OWNER_QQ>": "秋楠" },
  "personaPerChat": {
    "private:<OWNER_QQ>": {
      "templateId": "",
      "behaviorProfile": "card",
      "roleText": "<保留并核对原有身份背景，再合入上面的单一性格段>",
      "customRules": "<仅保留不冲突的权限外附加规则；没有则留空>"
    }
  },
  "conversation": {
    "promptHistoryExclusion": {
      "enabled": false,
      "chatKey": "private:<OWNER_QQ>",
      "ranges": [{ "from": "<YYYY-MM-DD>T00:07:00+08:00", "to": "<YYYY-MM-DD>T00:28:59.999+08:00" }]
    }
  }
}
```

排除仅作用于指定私聊的提示历史及本次唤醒展示，包括区间内的自己发言和结构化引用。
不删除存档、不改记忆、不改历史查询工具的访问范围，也不修改工具授权。
启用排除时，不续用可能已含旧内容的 lifecycle transcript；原 transcript 保留，
关闭后恢复正常选择。`stable-prefix-v2` 的布局与缓存标识机制保留。
已学习的独立记忆不属于历史区间过滤；此设置不声称清除或遗忘记忆。

`send_message.inner_thought` 只接受 15 字内的语气/第一反应短标签，例如“不服”或“着急”，
不写推理过程。模型新调用的 schema 要求它；旧调用省略时继续发送正文。
标签在工具参数、MCP 宿主审计及模型调用历史留存之前剥离，不进入 OneBot 消息。

本地回归使用假数据与 mock，不调用真实模型；它能验证提示、工具、传输和隔离，
不能代替部署后的口吻体验验证。本次不部署、不重启、不连接生产。

## 可重复的体积与回归验收

`test/fixtures/private-tool-catalog.mjs` 固定身份、时间和合成资料，把序列化的 messages
固定为 8,238 个 JavaScript 字符；这只是容量参考，不是用户真实对话。
基线从提交 `0aede07432c62e841930995ebc0dc4ecb0e3bcef` 的真实工具及提示工厂读取，
本地当前版本使用真实工厂，并经 AGY `prepareMcpInvocation` → stdio MCP `tools/list`
取回 eager schemas，与 OpenAI 工具序列化逐项比较。

| 项目 | 基线 | 修复后 |
| --- | ---: | ---: |
| 常驻工具数 | 45 | 14 |
| tools JSON 字符数 | 23,932 | 4,734 |
| messages JSON 字符数 | 8,238 | 8,238 |
| `JSON.stringify({messages, tools}).length` | 32,192 | 12,994 |

这些是假 fixture 结果，不能与旧生产样本 29,317 直接相减，不能推导真实模型 token 数或口吻。
完整历史 checkout 可重复前后对比；浅克隆缺少基线时只跳过历史对比，当前预算和真实 MCP 验收仍运行。
私聊以 14 项白名单为上限，已关闭或未授权的功能仍撤下；Linux 仅常驻
`linux_find_workspace_files`、`linux_read_workspace_material` 两个只读工具，其余 `linux_*`、
办公与低频工具按需发现。不改 Linux 执行器或其授权，目录仍须由管理员在本轮明确指定。
群聊保留原来的工具常驻及技能提示行为。

```sh
node --test test/private-tool-catalog.test.mjs
node --test test/private-prompt-regression.test.mjs
node --test test/send-message-transient-label.test.mjs
node --test test/memory-v2-orchestrator-linux-shell.test.mjs
node test/test-prompt.mjs
```

上述四个测试文件分别覆盖目录与体积、提示与历史、OneBot/MCP/审批标签剥离、真实编排器的
发现执行与敏感记忆边界。最后一项含假的本机容器 socket，不连部署实例。
