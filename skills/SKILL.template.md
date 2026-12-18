---
name: trio
description: 用户明确调用 /trio、$trio 或三脑协同时使用。{{label}} 主控在同一张看板上分配写作、审查和编码任务。
---

# Trio · {{label}} 主控

当前 host="{{host}}"。原主会话负责委派和验收，已受委派的成员不得嵌套派发。遵守本机 {{rules}} 中的文件范围、外发授权、项目登记和交接要求。

入口为 `node --no-warnings "{{cli}}"`。先读 [主控执行步骤](<{{doc}}>) 中「给两端主控的执行步骤」。咨询和查看状态用 `preview`、`models offline`、`show` 或 `doctor`，不派发。

1. 核实用户要求、真实工作区、允许改动的相对文件和验收条件。向 `create` 传入 UTF-8 JSON，设置 `host="{{host}}"`。只读任务用 `files=[]`。两项独立任务在同一卡片上分别写入最少必要的 `reviewTask` 与 `dsTask`。用 `open` 展示，用原任务 ID 执行 `follow`。已有任务先 `show`，禁止绕开看板重派。
2. {{review}} 保留用户点名的 `reviewModel` 和 `reviewEffort`。缺少型号或档位时说明并停止。
3. DS 默认 Flash High。说明预估输入、输出和范围，每任务至多询问一次。已获明确授权时用 `allow`，否则等面板授权。仅用户可开启项目免询问。禁用时传 `ds=false`，途中停用执行 `stop` 并核实终态。
4. 分清调用回执与验收。无回执时核对原任务，文本中断用 `recover-text`，用量缺报记未知。写入前核验计划、清单和同一会话，确认后才 `approve-plan` 和 `run`。未确认终止前禁止并发接管。主控独立核对结果、实际差异和测试后，使用 `done <id> accept` 附真实证据。
