# Hermes A2A MCP 当前状态

2026-12-21 在 Hermes-1 部署桥接 0.2.0，运行代码对应 `e66c5a5a8607`，Hermes Agent 为 1.0.8 加本地提交 `7911d19671`。本次集成沿用原双向业务分支的历史和已部署的请求诊断，未改动 Hermes 源码，未增加常驻服务。主项目沿用 `kumaxs/a2a-mcp` 和 `main`。

## 部署

- ChatGPT 通过既有 Secure MCP Tunnel 接入本机桥接服务（8931），唯一直接注册目标为 A2Agent（独立 profile `a2agent`，9901）。其他 profile 未切换。主动唤醒保持关闭。
- launchd 仍使用 `com.kumaxs.a2a-mcp`。运行目录为用户 Application Support 下的 `a2a-mcp/releases/e66c5a5a8607`，由同目录树的 `run.sh` 选择版本。旧业务工作树及原有未提交修改保留。回退副本在 `backups/pre-hermes1-8aa83adc92dd`，包含私有配置，均留在设备上。
- A2Agent 移除旧补丁的 `async_tasks` 配置，`A2A_REPLY_TIMEOUT` 设为 86400 秒。桥接端按 [Hermes 接入说明](docs/hermes.md#hermes-1-local-profile) 使用流式接单、持久化和按执行记录取消。后续升级优先用官方接口，避免修改 Hermes 源文件或覆盖原生插件。

## 验收

- 已核对 124 条历史任务的 ID、会话、状态和回复。桥接重启后可查询新旧任务。相同 message_id 和内容的并发异步提交得到同一个任务 ID。省略该字段的两次调用视为独立提交。
- ChatGPT 实际收到 A2Agent 指定回显。测试时前台 sleep 进程已经启动，经 ChatGPT 取消后进程退出，任务再查为 CANCELED。Hermes 原生 A2A 可能把中断提示作为已完成的回复，桥接以匹配的 prompt.receipt 执行结果判定取消。
- 反向链路使用现有 A2Agent 配置完成只读鉴权查询。原订阅、唤醒设置和入站任务文件未改变。未触发付费唤醒。类型检查、17 项测试和构建均通过。
