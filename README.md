# Trio · 桌面协作看板

在 Codex 或反重力的主对话里输入 `/trio` 和任务。原主对话负责分工、复核和交付。日常写作、代码、文件生成和只读审查共用一套流程。主控根据提示词、难度和文件范围选择步骤。简单任务可直接完成，复杂任务可先交对端评审，文稿确认后再生成文件。关闭面板只停止显示。

| Codex 主控 | Antigravity 主控 |
| --- | --- |
| ![模拟的 Codex 双分支任务](docs/codex.png) | ![模拟的反重力双分支任务](docs/antigravity.png) |

## 快速开始

在 Windows x64 上使用 Node.js 24、Windows PowerShell 5.1 和 .NET Framework 4.8。进入仓库根目录即可构建和运行离线测试。下列命令无需安装 npm 依赖，不派发模型任务。上图来自离线 WPF 测试。

```powershell
npm.cmd run build
npm.cmd test
npm.cmd run test:panel
'{"host":"antigravity","prompt":"只用 DS 计算 150 的 12%，只回复数字。","files":[],"textReview":true}' | node --no-warnings trio.mjs preview
.\Trio.exe
```

预演只显示拟分配的步骤，首次打开看板时任务列表为空。实际派发依赖本机已配置的桥接程序和账号。仓库包含看板、调度、桥接适配器、技能模板和测试。CodexMonitor、反重力用量插件、各模型客户端、桥接服务与登录凭据由本机单独提供。

### 连接主会话

先运行 `node setup.mjs both --sidecar` 查看计划。确认安装位置后执行 `node setup.mjs both --sidecar --apply`。也可将 `both` 换成 `codex` 或 `antigravity`，仅安装 Codex 时去掉 `--sidecar`。脚本会按当前目录生成技能和可选的反重力启动配置。若任一目标已存在且内容不同，会拒绝整批写入。保留已有自定义配置，手动核对路径后再合并。

运行 `node --no-warnings trio.mjs doctor` 检查安装。缺少某个集成会使完整自检返回 `ok=false`，仍可构建、运行离线测试和打开独立看板。

| 功能 | 本机依赖 |
| --- | --- |
| Codex 与反重力相互评审 | 用户目录下的 `Documents/Codex/tools/antigravity-bridge`、`.gemini/config/codex-bridge` 和 `AppData/Local/CodexAntigravityBridge` Python 环境 |
| DeepSeek 文本复核 | 用户目录下的 `.gemini/config/deepseek-mcp/server.mjs` |
| DeepSeek 只读计划和受限写入 | 用户目录下的 `Documents/Codex/tools/deepseek-bridge/server.mjs`，项目须已授权登记 |
| 标题栏入口 | 支持 Trio 的相邻 CodexMonitor 或反重力用量插件及配套启动配置 |

### 数据与授权

任务、授权、用量和模型目录保存在本机 `.local/`。分享代码时请排除该目录、会话记录、备份和个人配置。授权后，对应步骤会把任务所需内容发送给所选模型。图标来源和许可见 [assets/LICENSE.txt](assets/LICENSE.txt)。

## 打开看板

- **Codex** 点击用量条左侧的「Trio」展开或收起看板。两块面板各自开关，空间足够时左右并排。窗口过窄时使用右键菜单。托盘图标默认隐藏，右键监控条可打开 Trio、退出或勾选「显示托盘图标」。暂停标题栏时临时显示图标，右键选择「恢复标题栏」即可恢复。旧的 `CodexMonitor.Trio.exe` 入口仍可用。
- **反重力** 在顶部运行计数左侧点击「Trio」。再次点击收起。看板和原监控各自开关，原插件保留自己的焦点策略。独立的 `Trio.exe --antigravity-button` 通过可访问性接口定位原监控栏。移动或调整窗口大小时，按钮和已展开的看板按 Windows 窗口位置事件同步移动，停下后再校准。无需修改原插件。窗口过窄、原插件隐藏或定位失败时按钮自动隐藏。插件更新若改变控件标识，需要更新定位逻辑。
- **独立打开** 可使用 `Trio.exe`。两端共用本机任务库，标题栏入口优先选取对应主控的最近任务。若同一主控有多个项目，请核对任务和工作区。

两块面板为 540 × 608 个 Windows 逻辑像素，在本机 150% 缩放下为 810 × 912 像素，屏幕空间不足时内部滚动。反重力的独立启动配置在 `%USERPROFILE%\.gemini\config\sidecars\trio-monitor\sidecar.json`，CodexMonitor 也会在反重力切到前台时检查入口。二者共用单实例锁。反重力退出约 35 秒后，入口进程自行结束。没有新增 Windows 服务、监听端口或手机端。

## 使用面板

- **放大工作区** 点击「DS 授权」右侧的四角按钮，可把「成员分工」「时间线」「产出」中的当前页放大。再次点击或按 Esc 还原。点击时间线中的任一条可查看详情。放大后成员行还显示派发时间和回执正文。
- **并行任务** 同一张卡上，主控居中，两侧按实际调用分别亮起。由 Codex 发起时左侧是反重力，指定 Gemini 模型时显示 Gemini。由反重力发起时左侧是 Codex。某一项完成或心跳中断只影响对应的连线。手动选择历史任务会在本次打开期间固定显示该任务。
- **蜂巢看板** 顶栏点击任务名切换记录，中间六边形始终显示该任务的主控。点成员图标查看职责、最近动作和所负责的步骤。在「成员分工」点主控行的「+N」展开已登记的子代理，点子代理查看当前工作和更新时间。
- **进度卡** 显示已完成的步骤数。点击后可以逐项查看依赖、回执和等待原因。选中尚未开始的评审或实现，确认后可改派。心跳缺失或延迟时，面板暂停连线动画，保留原调用。
- **DS 授权** 分工涉及 DS 时，面板列出预估输入、输出、工作区和目标文件。预估包含上下文重读和缓存。点「允许本任务」后，本任务的后续调用无需重复确认。点「由主控接手」会停用本任务的 DS。关闭弹窗只收起提示，仍可点「DS 待授权」处理。
- **本项目后续任务免询问** 默认关闭，开启后只对同一主控及同一实际项目目录生效，不向父子目录、其他主控或其他已存在的任务扩散。点击「关闭本项目后续任务免询问」恢复以后首次询问。用户明确禁用 DS 的任务不继承授权。
- **停用 DS**拦截本任务的新请求，清除本项目后续免询问设置，并尝试取消已启动的 Harness 作业。已送出的文本无法撤回，磁盘改动不会自动回滚。终止未确认前不可接手写入。停用后重新授权仍需手动改派。
- **时间线** 记录实际派发、等待、失败、重试、回交和验收。**产出** 显示工作区、交回摘要、文件清单和主控验收证据。仅展示 Trio 派发或主控登记的活动。若取消时桥接没有返回用量，时间线会标记缺报，累计只含已回报部分。
- 本机 `.local\trio.db` 保存项目路径、任务摘要、答复和事件。不要输入密钥、整篇私密原文或未经授权的外发内容。

## 给两端主控的执行步骤

**模型选择** 主会话沿用当前模型。需要委派时按以下规则选模型，用户当次点名优先。

- Codex 主控时，常规和复杂评审默认 Neon High，简单任务默认 Helium High。简单核对、拼写等可自动识别，主控确认简单时可传 `difficulty="easy"`。反重力主控时，对端默认最新可见的 Astra High。DS 使用官方滚动 `deepseek-flash`，Harness 沿用已核对的提供方 High 默认值，纯文本复核显式传 High。
- 保留用户点名的完整编号、名称或简称。传 `reviewModel` 时使用用户原意，例如 `Hydrogen`、`Neon`、`Claude Sonnet` 或反向的 `Sol`。没有点名时省略该字段。默认 High，特意要求其他档位时用带档位的完整编号或 `reviewEffort`。未列出具体档位的独立模型会向客户端请求 High，实际支持情况由客户端决定。单次对端评审只选一个模型。模型不在目录、缺少指定档位或有歧义时停止并说明，不替换为其他模型。
- 按系列选择最新可用版本，明确指定带版本的编号时保留该版本。反重力清单来自 `agy models`。缓存六小时，过期后按需查询，不设置后台定时器。查询只取型号，不发送聊天内容或生成回答。清单失效时只有需要对端的建单和显式查清单才尝试刷新。并发请求共用刷新锁，失败后保留旧清单、提示状态并等待 15 分钟再自动尝试。没有可用缓存时停止派发。反向使用 Codex 本机模型清单中可见的 GPT 模型。只影响新任务，已登记的任务按原模型继续。成员详情显示派发指定值。
- 在 Trio 目录执行 `node --no-warnings trio.mjs models` 查看清单，`models refresh` 立即刷新，`models offline` 只读本地缓存。设置 `TRIO_MODELS_OFFLINE=1` 可限制本进程读取本地清单，这个选项不阻止正式任务派发。通过 stdin 向 `node --no-warnings trio.mjs preview` 传入 `{"prompt":"用 Hydrogen 复核结果"}` 可以离线预演分工和用量，不刷新目录、不打开任务库、不调用模型。

**独立分工只建一张卡。** 如果对端复核和 DS 的只读任务互不依赖，主控在同一份建单 JSON 中填写 `reviewTask` 和 `dsTask`，写成各自可以独立执行的简短指令，附上各自需要的数据。分工字段会分别发给对应成员。保留原提示中的停用条件。没有提供分工字段时，路由也识别“同时派发 Gemini 和 DS”以及分行的“Hydrogen：…”“DeepSeek：…”等指令。

- 不创建文件的独立分析使用 `files=[]`。DS 只执行一次 Harness 只读计划，收到已验证、零改动的结果后即回交，禁止再派写入。仍需预先登记准确项目并检查交接。反重力主控可在文本外发已获授权的情况下指定 `textReview=true` 走纯文本复核。
- 有目标文件时，彼此独立的复核和 DS 规划可以并行。需要先定稿或明确要求先评审再实现的步骤按原依赖顺序执行。写入始终等待评审完成和主控批准，不并行改同一组文件。
- 在同一主线程执行一次 `follow`。Codex 主控会并发派发两项只读任务。反重力主控从同一张卡取得 `dispatch` 后立即发起原生 Codex 审阅，由桌面助手核对当前调用的一次性凭据，接管并行的 DS 只读步骤。终端命令退出后，助手启动的任务仍可继续。只回交一次原生回执。若返回 `parallelError`，先检查 `show` 再用原线程的 `run` 接续。其他成员仍在执行时不要重复派发。

在原主线程调用 `node --no-warnings "<本文件所在目录>\trio.mjs"`。在其他项目中使用该绝对路径，项目目录始终取真实目标项目。不要模拟主会话环境、嵌套委派或把这里的命令交给用户逐条执行。只用用户授权的内容，继续遵守本机对原文件、外发、项目注册、交接和绘图的要求。

1. 提炼用户意图，保留禁止条件。只把允许改动的相对文件名放进 `files`，写入任务提供可执行的 `acceptance`。未明确文件先只读核对。主控自评确有需要才传 `difficulty="hard"`，默认自动判断。无外发许可的内容留在主控。用户禁止 DS 显式传 `ds=false`。反重力主控只在明确授权发送本段文字时使用 `textReview=true`。
2. 用 `create` 读取 stdin 上的 UTF-8 JSON，返回值含任务 `id`。调用 `open` 展开看板。新任务可直接用 `start` 合并创建、打开和运行，需先完成可能用到的桥接注册及交接。不要用两个命令重复建单。仅需查看时直接打开程序或 `list`、`show <id>`。
3. 以 `show <id>` 的当前步骤为准。仅在用户已授权精确项目且需要 Harness 时，使用 PowerShell 命令 `node "$HOME\Documents\Codex\tools\deepseek-bridge\admin.mjs" register "<workspace>"`。首次 DSH 编码委派前，Codex 按本机交接规则用真实主线程完成 checkpoint 和 sync。`follow <id>` 派发就绪步骤并等待面板授权最多 120 秒，超时保留待授权状态。`run <id>` 不等待用户。首次授权以面板为准，在聊天告知预估和待授权状态即可。用户已在聊天明确允许本任务时用 `allow <id>`，不重复询问。仅凭自动分工、提及 DS 或调用 Trio 均不可代为同意。项目免询问只由用户主动开启。
4. 反重力主控收到 `dispatch` 时，直接用原生 `codex_bridge/agent_codex` 执行一次 `dispatch.arguments` 中的只读请求。将该工具实际返回的 `status, agent, mode, cwd, session_id, thread_id, reply` 组成 JSON，通过 stdin 交给 `receive-review <id>`，然后 `run <id>`。成功结果会核对本机桥接登记的线程。仅有 `awaitingReview` 时等待原调用，禁止重发。回执缺失或不匹配时保留原调用，不能补造标识。
5. Harness 规划时 `allowFiles=[]`，只读分析不转写入。`计划待主控复核` 时核验只读结果、文件、测试和已验证的 sessionId，合格后 `approve-plan <id> <digest>` 用本次返回的摘要指纹，再 `run <id>` 同会话写入。中间的主控核验不再打扰用户。主控核验期间若目标文件发生变化，会拒绝本次写入，使用 `handover <id>` 后复查差异。用户要求停止立即 `stop <id>`，确认终止和残留改动。
6. 主控负责的 `review`、`draft`、`build`、`text` 按需自行完成，先核对文稿并把可用素材放进授权范围，再生成文件。使用 `done <id> <步骤名> "实际证据"` 后继续 `run <id>`。原生子代理开始、等待、结束时将 `{"agent":"scanner","state":"running","note":"核对变量口径"}` 等摘要经 stdin 交给 `note <id>`，状态为 `running / waiting / done / failed`。同一角色并行时，分别使用独立名称。独立复查实际差异、测试和视觉结果后再 `done <id> accept "验收证据"`。没有证据不标通过。
7. 仅在已确认原调用结束后 `handover <id>` 交回主控，失败的只读审阅可用 `retry <id>` 后再运行。手动分配使用 `assign <id> review antigravity` 等，主控和对端可承担审阅，主控和 DS 可承担实现。回复用户时说明实际参与者、已验证内容与剩余限制。

## 断线与恢复

运行 `node --no-warnings trio.mjs doctor` 可在本机检查两个入口、技能路径、桥接文件和数据库，列出未结束的调用和用量缺报。自检不访问网络，不发起模型调用，也无法证明远端额度可用。

- DS 文本派发满 245 秒后，可用 `recover-text <id>` 核对原进程、会话锁及保存的答复。它不会调用模型。进程仍在运行或证据冲突时保持锁定。原调用已结束且没有回执时，记录中断和用量缺报。只有需要重试时，才在原主线程执行 `retry <id>` 和 `run <id>`。
- DS 有编号时，`poll <id>` 或再次 `run <id>` 会查询原作业。若启动回执丢失，回到原主线程执行 `recover <id>`。只接受派发指纹、起始时间、工作区、阶段、文件范围和续接会话都符合的唯一记录。若已停用，会先请求取消再查状态。没有明确匹配时保持锁定，不能重新派发。
- `show <id>` 中 `blockedBy` 列出未完成的前置步骤。`observation` 为 `stale` 表示超过 30 秒未更新心跳，`unavailable` 表示无法读取，均不能据此判断进程已结束。
- `attempts` 按调用记录阶段、起止时间、终态、改动数与已返回的工具名、缓存和用量。`usageComplete=false` 表示有终态缺报，`usageMissing` 是缺报阶段数。旧任务可从启动事件和用量回执数识别缺报。只对已发出、已登记的活动作统计。

以下为 PowerShell 7 示例，仅建单和打开，不调用模型。运行位置为 Trio 目录，实际任务应替换工作目录、主控和内容。

```powershell
$cli = (Resolve-Path .\trio.mjs).Path
$spec = @{host='codex';workspace=(Get-Location).Path;prompt='只读复核调度规则，不用 DS';files=@()}
$room = $spec | ConvertTo-Json -Compress | node --no-warnings $cli create | ConvertFrom-Json
node --no-warnings $cli open
node --no-warnings $cli show $room.id
```

## 本机构建与测试

默认仅构建 Trio，原有的 `-PanelOnly` 参数仍兼容。若相邻目录中有可信的 CodexMonitor 源码，使用 `.\build.ps1 -WithMonitor` 可同时构建两者。覆盖正式程序前先退出对应助手。

```powershell
.\build.ps1
node --no-warnings --test --test-isolation=none core.test.mjs planner/*.test.mjs panel.test.mjs
```

正式入口运行时可用 `.\build.ps1 -Stage` 生成独立的 `Trio.Stage.exe`。在测试进程设置 `TRIO_TEST_STAGE=1` 后再执行上述 Node 测试，结束后移除该变量。另设 `TRIO_CAPTURE=1` 会把测试图保存到 `.local\hive-*.png`。CodexMonitor 的 `panel-check.ps1` 仅在加上 `-Capture` 时保存截图。头像资源和许可在 `assets`，构建时嵌入程序，无需联网下载。

离线测试使用独立数据库和模拟桥接回执，验证原生 WPF 的授权、拒绝、停用、改派、切换任务、展开子代理、时间线、产出和短屏滚动。此前实机联测已跑通 Codex 主控向反重力发起只读评审、反重力主控向 Codex 发起原生审阅、DS 同会话计划和写入、计划中断及文件写出后中断。中断测试的保留文件可用 `node checks/writer/cancel.probe.mjs` 独立复测。

在 Trio 目录运行 `powershell.exe -NoProfile -NonInteractive -STA -File .\checks\follow.ps1`，可用透明测试窗口验证按钮和展开面板的位置。测试停用轮询，连做 24 次移动和宽度调整，每次允许误差 1 个物理像素。测试暂存版本时追加 `-Exe Trio.Stage.exe`。
