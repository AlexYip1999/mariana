# 马里亚纳之心（Mariana Heart）

跨平台、宿主无关的 Agent 运行时与多 Agent 协作平台。同一份 core 支撑 CLI、Hub 工作台、Mariana Desktop、参考 Host 与后续 UE 接入。CMake 项目名仍为 `agent_core`，代码命名空间暂用 `agent::`。

仓库：[AlexYip1999/mariana](https://github.com/AlexYip1999/mariana)

## 当前状态

- **核心运行时**：F0/A2.5 与 F1 收尾已完成。已实现 `Agent`/`AgentSession`/`AgentRunner`、Turn 事务、`ToolDispatcher`、取消/预算/并发控制、`ContextProvider`、`Validator`/`JsonAnswerValidator`、只读工具 `read_file`/`list_dir`/`search_text`、trace、metrics、CLI 和参考 Host Adapter。
- **记忆与评测**：Memory Phase 1/2 已完成，包含 Noop/InMemory/JSONL 存储、规则/模型摘要、会话压缩和每轮召回；`agent-eval` 有 14 条 mock 任务，支持 mock/real 模式，覆盖长期记忆与只读工具。
- **多 Agent 与外部引擎**：能力装配、AgentWorld 编排、离线团队与市场示例、ACP 连接器（Codex、Claude Code、DSH）及团队 CLI 均已落地。
- **Hub 与 Desktop**：Hub 提供本机会话工作台、虚拟团队、组织管理、终端、技能库和角色记忆；Windows x64 的 Mariana Desktop 当前版本为 0.1.3，支持托盘运行、独立协作窗口、本地文件预览和交付物导出。
- **智能组织 0.2.0**：已实现项目级「智能派工试点」、结构化交付与授权交接、独立验收/人工确认、产物配额、局部返工与回滚、幂等恢复和受信任程序验收；旧任务沿用原协议。详见[复核与修复记录](docs/intelligent-organization-0.2.0-verification.md)。

按[0.2.0 实施方案](docs/intelligent-organization-0.2.0.md)的建议排期，模型能力目录、路由配置界面和费用预算账本从 0.2.1 起引入，0.2.0 仍使用岗位绑定的模型。当前客户端安装包版本仍是 0.1.3，0.2.0 这轮未生成或发布新安装包。

仓库里**还没有 UE 插件**；`source/hosts/reference/` 是纯 C++ 参考 Host Adapter（SendAsync/worker、RunHandle/generation、主线程 ToolScheduler、迟到结果抑制），UE 侧可按它对齐实现。

## Mariana Desktop 客户端

Windows x64 支持托盘运行、独立协作窗口、本地文件预览和交付物导出。见 [客户端安装、构建和回归](docs/desktop.md)。客户端内置本地 Hub 服务，也可以从菜单打开浏览器界面。

## 用 Mariana Hub 管理 Agent 对话和虚拟团队

在仓库根目录启动本机工作台，需要 Node.js 22.12 或更新版本。打开 [Mariana Hub](http://127.0.0.1:4317/)，在「会话」里和单个 Agent 讨论，打开输入框下方的「团队模式」后即可选择项目和工作组。点击消息上的「引用到团队」会把这一条放入可编辑的目标草稿。团队不会自动收到单聊记录。

```powershell
cmake --preset vs2022
cmake --build --preset debug --target agent-hub-host
npm.cmd --prefix apps/hub run build
node .\apps\hub\server.mjs
```

在 [组织管理](http://127.0.0.1:4317/#team) 创建项目、工作组和岗位。回到会话后生成开工方案，核对助理安排的人选和依赖，批准后查看执行流程，验收或退回修改。点击「引用到单聊」可继续讨论交付。组织管理仍提供原有的手动派工、助理拆单和历史任务入口。

在会话侧栏打开「Agent 库」，选择现有助手或新建 Agent。创建项目助理或添加岗位时选择「复用 Agent」，即可让同一 Agent 加入不同的虚拟团队。职责、能力、技能和记忆共用，私聊历史、岗位别名和项目任务各自独立。离线模式可演练整个流程。详见 [Hub 使用与架构](docs/hub.md)。原有 CLI 命令仍可独立使用。

要给 Agent 配置自己的团队，在「Agent 库」保存成员档案，选择各自的模型、职责、技能和记忆，再从上级档案的「子团队」添加直属成员。支持两层下级，可跨 Codex、Claude Code 和 DSH 逐级汇报。单聊、手动派工和助理拆单共用这个配置。详见 [配置子团队](docs/hub.md#配置子团队)。

需要按任务选人时，为对应的主管勾选「自主派工」。主管可以自己做，也可以根据直属成员的岗位能力拆分任务，让独立工作并行、有关联的工作依次交接。审核时可定向退回一次，受影响的后续工作随之重做。默认关闭，已有团队仍按原来顺序执行。详见 [自主派工与复审](docs/hub.md#自主派工与复审)。

在会话的「协作动态」中查看[子任务实时进度](docs/hub.md#子任务实时进度)。普通工单、固定子团队、自主派工和原生子 Agent 共用进度通道。多张工单按事件到达顺序合并展示，能看到谁给谁派工、谁已反馈、退回原因和重做范围。执行结束后可点击「回放过程」逐条重看。

也可以在「Agent 库」为 Codex、Claude Code 或 DSH 勾选「原生子 Agent 协作」，保存后，该 Agent 可在单聊和获批工单中调用两名同引擎的子 Agent 分工与复核。此开关默认关闭。协作会增加模型调用和费用。配置要求、回执和真实接力验证见 [原生子 Agent 协作](docs/hub.md#原生子-agent-协作)。

## 验证派工、局部返工与恢复（0.2.0）

在[组织管理](http://127.0.0.1:4317/#team)选中项目根节点，勾选「智能派工试点」。开启后新建的助理方案使用 v2 协议；关闭后新建方案回到 v1，已有任务沿用原协议。该开关默认关闭。

v2 把「已收件」与「验收通过」分开：上游交付只有在独立验收或指定人员确认通过后才会启动下游。工单按批准的结构和字段授权交接，未授权的内容不会转交；交付产物按执行段、节点和尝试入库并受配额约束。重复的审批、返工和节点验收请求按幂等标识返回原结果，重启后可恢复已保存的方案、交付与回执，无法核实的调用不会自动重发。

可从节点发起局部返工或回滚，未受影响的合格分支不重跑；同一根任务最多批准两轮局部返工。岗位、契约、授权、交接字段或验收程序与批准版本不一致时需要重新核对。旧宿主无法执行的 v2 方案会停在待批，原有手动派工、单聊和顺序流程不受影响。

默认使用内置验收规则和人工审阅；额外的程序验收只接受受信任宿主注册并限定到项目的规则。完整规则、验证范围与未覆盖边界见[0.2.0 复核与修复记录](docs/intelligent-organization-0.2.0-verification.md)，设计与验收矩阵见[实施方案](docs/intelligent-organization-0.2.0.md)。

## 从命令行创建团队

在仓库根目录运行。示例用脚本模型完成两张工单，无需 API Key。

```powershell
cmake --preset vs2022
cmake --build --preset debug --target agent-cli
.\build\vs2022\bin\Debug\agent-cli.exe --team --script .\resources\team-demo.txt
```

去掉 `--script` 和文件名可进入交互模式。通过 `/team create studio` 创建团队，`/dispatch` 发布任务，`/event` 上报能力，`/status` 查询进度。详见[命令及完整示例](docs/agent-world.md)，支持原生 Agent 和外部 ACP 引擎。

## 离线运行多 Agent 协作

团队示例从名单装配成员。交付事件到达后，工单等待合格的 QA，再由负责人复核、下游执行。商人示例用同一套实体和事件机制处理库存变化。两个示例都可离线运行。

```powershell
cmake --preset vs2022
cmake --build --preset debug --target agent-team-demo agent-market-demo agent-mixed-demo
.\build\vs2022\bin\Debug\agent-team-demo.exe --config .\resources\team.json --plan
.\build\vs2022\bin\Debug\agent-team-demo.exe --config .\resources\team.json
.\build\vs2022\bin\Debug\agent-market-demo.exe
.\build\vs2022\bin\Debug\agent-mixed-demo.exe
```

详见[多 Agent 接入与事件规则](docs/agent-world.md)和[按能力装配 Agent](docs/agent-assembly.md)。`AGENT_CORE_BUILD_ORCHESTRATION` 和 `AGENT_CORE_BUILD_ASSEMBLY` 默认开启，可分别关闭。关闭装配后可直接无参运行 `agent-team-demo.exe`。原单 Agent 宿主无需链接新库。

`agent-mixed-demo` 用两个模拟外部成员和一个原生 Agent 跑通同一工单。在 Windows 上还可构建 `agent-acp`，通过 ACP 接入 Codex、Claude Code 和 DSH。详见[异构 Agent 接入与测试](docs/agent-endpoints.md)。关闭 `AGENT_CORE_BUILD_CONNECTORS` 可省略外部连接器，离线示例仍可运行。

## 目录

| 路径 | 说明 |
|---|---|
| `apps/hub/` | 本机 Hub：Node 服务、浏览器工作台、顺序流程和 Node 测试 |
| `apps/desktop/` | Windows x64 Electron 客户端封装、安装器、发布清单和测试 |
| `docs/` | 架构、Hub、客户端、接入、实施方案与复核文档 |
| `source/` | 源码根目录：每个模块自包含 `include/` + `src/` + `CMakeLists.txt`（见 `source/README.md`） |
| `source/core/` | 引擎无关核心：`include/agent/` 公共 API + `src/` 实现 |
| `source/integrations/` | 外部集成：模型、传输、存储等平台/协议实现 |
| `source/integrations/connectors/` | Windows 进程管理及外部智能体 ACP 连接器 |
| `source/hosts/acp/` | 引擎握手、单次文本任务和异构工单示例 |
| `source/integrations/transport/` | 传输层：`HttpTransport` 接口 + Windows 临时 `WinHttpTransport`；跨平台将换 libcurl |
| `source/integrations/model/` | 模型层：`ChatModel` 接口在 core，`OpenAiChatModel` 在 integrations |
| `source/runtime/` | 通用 Agent 运行时：`Agent`（身份 + `AgentScope` + 会话 + `AgentDependencies`）、scoped `ServiceRegistry`、`AgentSession`（`Send`）、`AgentExecutor`、`AgentRunner`、`RunContext::Create`、`ExecutionId`、`TurnTransaction`、`TurnWorkspace`、`RunOutcome`、`TurnRecord::ToEvent`、`ToolDispatcher`、`ToolDescriptor`、`ValidateComposition`、`ToolRegistry`、`ToolPolicy`/`ContextPolicy`/`ToolOutputPolicy` |
| `source/plugins/tools/` | 内置工具实现：`ReadFileTool`（WorkspacePathPolicy、句柄级复核、敏感文件拒绝、UTF-8 校验、大小限制）、`ListDirTool`（排序目录列表、敏感/symlink 跳过、条数截断）、`SearchTextTool`（大小写敏感子串检索、行号输出、敏感/二进制/大文件跳过） |
| `source/plugins/traces/` | JSONL trace 插件：默认开启，记录 turn/model/tool/usage，内容截断与 key 脱敏；usage 聚合与 trace viewer |
| `source/plugins/memory/` | 记忆插件：`NoopMemoryStore` / `InMemoryMemoryStore` / `JsonlMemoryStore` / `RuleBasedSummarizer` / `ModelSummarizer`（Phase 1/2） |
| `source/plugins/metrics/` | metrics 插件：token/速度/缓存/上下文/费用统计 |
| `source/hosts/cli/` | 交互式命令行：普通对话、`--team` 团队终端、`--plan workspace` 预览和 `--memory` JSONL 记忆 |
| `source/hosts/reference/` | 纯 C++ 参考 Host Adapter：`SendAsync`/worker、`RunHandle`/generation、主线程 ToolScheduler、迟到结果抑制（UE 接入的对照实现） |
| `source/assembly/` | 按能力声明解析依赖、检查授权、预览及创建会话 |
| `source/orchestration/` | 管理实体和组件，按会话调度命令，处理类型化事件、取消和结果通知 |
| `source/organization/` | 组织工作流：步骤、角色、交付判定与成员池 |
| `source/hosts/organization/` | 团队/项目宿主：规划适配、批量与动态团队执行、子团队、决定与恢复 |
| `source/hosts/common/` | CLI 和 Eval 共用的工作区工具工厂 |
| `source/hosts/team/` | 离线协作示例、岗位规则和工单状态 |
| `source/hosts/market/` | NPC 库存阈值与补货建议示例，无模型调用 |
| `source/eval/` | 离线评测工具 `agent-eval` 的实现 |
| `tests/` | doctest 单元测试及 CTest 集成测试，覆盖单 Agent 运行时、各宿主、工具和多 Agent 编排 |
| `scripts/` | 格式化 / 检查 / 校验脚本（PowerShell） |
| `third_party/` | 单头依赖（nlohmann/json、doctest） |
| `.dsh/skills/` | 项目级 DSH skill（`cpp-code-style` 代码规范） |
| `eval/` | 评测：`tasks.json`（14 条 mock 任务，含长期记忆与只读工具）+ `eval/README.md`；`agent-eval` 支持 mock/real 模式（mock 离线可复现） |

## 运行时架构

运行配置由 Session 单独持有，Runner 通过 `RunnerDependencies` 显式装配；`RunContext` 贯穿取消、截止时间和预算。`TurnTransaction` 由 Session 持有并统一处理历史提交/回滚；`TurnEvent` 在 commit/rollback 后由 Session 发布，`SystemNotifier` 在 runtime 层快照分发并隔离观察者异常。`ToolDispatcher` 处理策略、预算、去重、重放事件和执行记录。同一 Session 拒绝并发和重入，不同 Session 可并行；metrics / trace 由宿主按会话创建。宿主事件队列/UI 线程投递留到后续阶段。

智能组织 0.2.0 的审批、交付验收、产物配额和持久化在 `apps/hub/` 侧，规划适配、批量/动态团队执行和子团队在 `source/hosts/organization/` 侧；两者经 JSON Lines 宿主协议通信，工作流定义位于 `source/organization/`。

完整对象模型、生命周期和线程契约见 [运行时架构](docs/runtime-architecture.md)。

## 构建

要求：Windows + Visual Studio 2022（含 C++ 工作负载；CMake 组件默认随 VS 安装）。

### 方式一：VS 2022 打开文件夹（推荐）

VS 2022 → 文件 → 打开 → 文件夹 → 选择本目录。VS 会自动读取 `CMakePresets.json`（`vs2022`），选择 `agent-cli` 即可构建/调试。

### 方式二：命令行

CMake 未在 PATH 时，用 VS 自带路径：

```powershell
$cmake = "C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
$ctest = "C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\ctest.exe"

& $cmake --preset vs2022
& $cmake --build --preset debug
& $ctest --preset debug
& ".\build\vs2022\bin\Debug\agent-cli.exe" --version
```

## 代码规范

- [`.clang-format`](.clang-format)：基于 Microsoft 风格 + **Allman** 大括号。
- **右大括号 `}` 必须独占一行**（行首，保留缩进）：块级大括号 + 多行初始化列表的嵌套元素（后者 clang-format 不会自动展开，由 `check-format.ps1` 检查）；单行语句（`return {};`、`= {1, 2};`）例外；禁止 `if (...) { ... }`、`} else {`、多行列表里的 `{..., ...},`。
- **switch 的每个 `case`/`default` 必须用 `{}` 包成块**（即使只有一条 `return`/`break`）：`{` 在标签下一行、`}` 独占一行；连续 fallthrough 标签共用最后一个标签的块；clang-format 不会自动补 `{}`，由 `check-format.ps1` 检查。
- 4 空格缩进、无 Tab、行宽 120；`third_party/` 和 `build/` 不参与格式化。
- **命名**：类型与函数/方法 PascalCase；变量/参数 snake_case；成员变量 `m_` + snake_case；常量/宏 UPPER_SNAKE_CASE；命名空间全小写 snake_case；**C++ 源文件/头文件全小写 snake_case**（不用驼峰/中划线）。clang-format 只负责排版，命名靠评审与 `cpp-code-style` skill 约束。
- 修改 C++ 代码后的固定流程（本机是 Windows PowerShell 5.1 + 执行策略限制，需带 `-ExecutionPolicy Bypass`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\format.ps1        # 自动格式化（原地修改）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-format.ps1  # 必须退出码 0
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\verify.ps1        # 格式 + 构建 + ctest
```

> clang-format 由脚本自动定位：优先 `$env:CLANG_FORMAT`，其次 PATH，最后 Visual Studio 自带 LLVM（本机 `VC\Tools\Llvm\x64\bin\clang-format.exe`）。

- **提交需确认**：改完并跑完检查后先汇报改动与测试结果，等明确确认后再 `git commit`；不要自动提交，也不自动 push。

项目级 skill `cpp-code-style` 位于 `.dsh/skills/cpp-code-style/`，DSH 会话会自动加载，提示 agent 按上述流程检查。

## 安全（密钥与工具）

- API key 不写进仓库 / 配置文件 / 日志；CLI 只从环境变量 `DEEPSEEK_API_KEY` 读取。
- 配置文件里的 `api_key` / `key` / `token` 字段会被解析器拒绝。
- `endpoint` 必须是 `https://`；仅主机严格匹配 `localhost`、`127.0.0.1`、`[::1]` 时允许 HTTP。
- 自动加载的 cwd 配置若修改 `endpoint` / `api_key_env` / `model` / `system_prompt`，默认拒绝；需要时用 `--config <path>` 显式指定可信配置。
- HTTP 不自动跟随重定向，避免把 API key 和正文转发到其他地址；请求有总时限，响应默认限制为 8 MiB。
- 工具默认只能读 workspace 内的文本文件；拒绝 `.env`、`config.local.json`、`.git`、私钥等敏感文件。
- Hub 默认只监听 `127.0.0.1`，并校验 Host、Origin 和进程内令牌；不要将本地服务转发到公网。聊天、项目和角色记忆以明文文件保存在本机数据目录，请勿写入凭据或敏感内容。
- 智能组织 0.2.0 的额外程序验收只运行受信任宿主注册并限定到项目的规则，不执行模型生成的任意代码；缺少可信验收凭证的交付不会触发下游。
- 本地持久化请用 OS 凭据库，不要自研加密；UE / 打包客户端不要内置长期 key，走代理网关。
- 详细威胁模型见 [`docs/security.md`](docs/security.md)。

## 配置

- `resources/config.json`（提交到仓库）：共享默认值，不含密钥；构建时复制到 exe 同目录；
- `config.local.json`（gitignore）：本机覆盖，只写需要改的字段，字段级覆盖 shared；
- 内置默认值兜底；`--config <path>` 显式指定时只加载该文件；
- `tool_names` 为空数组表示禁用工具；非空名字必须存在于 ToolRegistry（CLI 默认注册 `read_file`、`list_dir`、`search_text`）；
- `memory_path` 或 CLI `--memory <path>` 启用 JSONL 长期记忆（命令行优先）；
- `max_context_chars` 控制发送给模型的 conversation 字符预算（0 = 不裁剪，默认 120000）；
- `timeout_ms` 是每次模型 HTTP 请求的总时限（默认 30000 ms，必须为正整数），包含响应正文接收；
- `turn_timeout_ms` 限制整轮总耗时（默认 120000 ms）；`max_tool_calls` / `max_tool_output_bytes` 限制工具尝试次数和正文总输出（默认 64 / 32768）；
- runtime 宿主可向 `Agent::Send(input, stop_token)` 传入取消信号，贯穿模型、工具调度和 HTTP；CLI 当前没有交互式取消命令；
- trace 插件默认开启；`/trace` 查看当前 trace，`/trace show <file>` 查看指定 trace；
- `/stats today|all` 聚合 trace usage；

## 设计文档

- [Mariana Hub：使用与架构](docs/hub.md)
- [Mariana Desktop 客户端](docs/desktop.md)
- [多 Agent 接入与事件规则](docs/agent-world.md)
- [按能力装配 Agent](docs/agent-assembly.md)
- [异构 Agent 接入与测试](docs/agent-endpoints.md)
- [智能组织 0.2.0 实施方案](docs/intelligent-organization-0.2.0.md)
- [0.2.0 复核与修复记录](docs/intelligent-organization-0.2.0-verification.md)
- [框架设计](docs/framework.md)
- [插件、ECS 与事件驱动架构提案](docs/agent-world-design.md)（能力装配、事件响应、会话调度、分批重构与离线验收）
- [ecs-agent、Polaris 与 SObjectizer 源码对照](docs/agent-world-sources.md)（固定版本、关键路径、测试和设计取舍）
- [Agent 循环设计](docs/agent-loop-design.md)
- [运行时架构](docs/runtime-architecture.md)
- [安全与密钥管理](docs/security.md)
- [构建与交付（静态库 / 头文件）](docs/build-delivery.md)
- [UE 宿主接入指南](docs/hosts-unreal.md)
- [ContextProvider 契约](docs/context-provider.md)
- [Memory 契约](docs/memory.md)
- [API 参考](docs/api.md)

## 下一步

- 按[0.2.0 实施方案](docs/intelligent-organization-0.2.0.md)的建议排期推进后续版本：0.2.1 做模型能力目录、路由配置界面和费用预算账本；0.2.2 再开放批准范围内的同引擎选模与有限升档；0.2.3 做离线校准与回退。
- 发布前验证：真实模型下的质量、用量和费用，已安装客户端的覆盖升级及完整回退演练；参见[复核与未验证范围](docs/intelligent-organization-0.2.0-verification.md#retest)。
- P1 硬化：模型重试/退避、token/费用硬上限、JSON Schema 参数校验。
- 真实 API 联调：设置 `DEEPSEEK_API_KEY` 后启动 `agent-cli`，在交互提示符输入“读取 README.md 并总结”；`agent-eval` 的 real 模式见 [eval/README](eval/README.md)。
- 跨平台正式实现：把 `WinHttpTransport` 替换为 libcurl（保持 `HttpTransport` 接口，UE 宿主仍用 `FHttpModule`）。
- UE 接入：按 [UE 宿主接入指南](docs/hosts-unreal.md) 在宿主工程实现 `FMarianaHttpTransport` + `UMarianaSubsystem`。

CLI 的配置与用法见 [`source/hosts/cli/README.md`](source/hosts/cli/README.md)，共享默认见 [`resources/config.json`](resources/config.json)。

## License

项目使用 **Apache-2.0** 许可证，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
第三方组件按其各自许可证使用（见下一节）。

## 第三方

- [nlohmann/json](https://github.com/nlohmann/json) 3.11.2（MIT），单头文件
- [doctest](https://github.com/doctest/doctest) 2.4.6（MIT），单头文件
