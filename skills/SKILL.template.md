---
name: trio
description: {{label}} 的默认跨模型委派入口。点名 DS、DeepSeek、DSH 或{{peer}}执行任务时使用，单独或组合均无需前缀。支持 /trio、$trio、三脑协同。咨询、举例和配置不派发。
---

# Trio · {{label}} 主控

<!-- trio-local-panel:begin -->
仅原主会话可委派，遵守 {{rules}} 的外发、项目登记、交接及授权要求。引用或讨论模型不构成派发或 DS 授权。缺任务先问。查状态用 `show <id>` 或 `doctor`，预演用 `preview`。

入口 `node --no-warnings "{{cli}}"`。复杂交付、返工或异常时按需查阅 [执行与恢复](<{{doc}}>) 对应小节。

1. 一项任务一张卡。向 `create` 传 UTF-8 JSON，含 `host="{{host}}"`、`prompt`、绝对 `workspace`、相对 `files` 和 `acceptance`。只读传 `files=[]`。保留限制与工作量比例，按难度分工，规划可委派。独立任务分别给 `reviewTask`、`dsTask` 最少必要内容。
2. 点名优先，保留 `reviewModel`、`reviewEffort`，缺档不替换。{{review}}
3. DS 默认 Flash High，先说明范围和预估用量。{{consent}}禁用传 `ds=false`，途中停用须 `stop` 并核对终态。
4. 静默 `follow <id> --compact`，仅应要求 `open`。{{native}}DS 写入前核验零改动计划、清单及同会话，再 `approve-plan`、`run`。同目录单写。独立复核结果、差异与测试后 `done <id> accept "证据"`。未报用量记未知。
5. 模块命令末尾加 `--compact`。按 outputRoot 和 artifacts 核验文件。验收前返工用原卡 `revise <id>`，只传本轮修改要求，再 follow。保留原模型和会话。排错用完整 `show <id>`。

**故障时自动回退原生 MCP**

- 无卡且确认 Trio 启动或任务库故障、尚未发送时，直接用已注册工具。{{fallback}}保持原模型、权限和范围，报告实际入口。
- 有卡先 `show`。仅当前失败步骤有 `fallbackTool`、无在途调用且工具可用时，执行 `fallback <id> <步骤名>`。原样用 `dispatch.arguments` 调 `dispatch.tool` 一次，原始回执经 stdin 交 `receive-mcp <id> <dispatch.call>`。DS 按原 jobId 用 `poll` 或 `deepseek_status`。
- 仅面板异常仍走 Trio。权限或策略拒绝、参数或模型错误不切换。`awaitingMcp`、超时、断线或状态不明只核对原调用，不重发。
<!-- trio-local-panel:end -->
