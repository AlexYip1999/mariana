# 混合部署原生和外部 Agent

`agent_orchestration` 用 `AgentEndpoint` 表示一个可接收任务的成员。岗位权限、工单和验收仍归宿主。原生 Agent 走 `Agent::Send`，外部 Agent 在自己的进程内管理模型和会话。成员间只通过工单和事件传递输入、结果及凭据。

## 1. 先跑不联网的示例

在仓库根目录使用 PowerShell。

```powershell
cmake --preset vs2022 -DAGENT_CORE_BUILD_ORCHESTRATION=ON -DAGENT_CORE_BUILD_CONNECTORS=ON
cmake --build --preset debug
.\build\vs2022\bin\Debug\agent-mixed-demo.exe
ctest --preset debug -R 'agent_(orchestration_tests|mixed_demo|acp_)'
```

`agent-mixed-demo` 执行模拟外部 QA → 原生复核员 → 模拟外部构建员。正常输出包含 `1 runtime turn, 2 external jobs`。可单独关闭 `AGENT_CORE_BUILD_CONNECTORS`，该示例和原生调度仍可用。安装 Node 20 或更高版本后重新配置可启用 ACP 离线测试，它们使用测试替身，既不用账号也不发模型请求。

## 2. 接入真实引擎

`agent_connectors` 和 `agent-acp.exe` 使用 Windows 10 / Server 2016 及以上版本的进程接口。需要 Node.js 和可信的本地 ACP 安装。构建不会下载引擎，仓库也不包含登录信息。可以直接指向 Rowboat 已安装依赖的目录。独立部署时，指定自己维护的安装根目录即可。

| 引擎 ID | 启动入口 | 本次联调版本 | 可选的宿主设置 |
|---|---|---|---|
| `codex` | `@agentclientprotocol/codex-acp` | 2.1.1 | `MARIANA_CODEX_PATH` 指定原生 exe，`MARIANA_CODEX_MODEL` 选择会话模型 |
| `claude-code` | `@agentclientprotocol/claude-agent-acp` | 0.86.0 | `MARIANA_CLAUDE_PATH` 指定原生 exe，`MARIANA_CLAUDE_MODEL` 选择会话模型 |
| `dsh` | `@deepseek-ai/dsh` 的 `--profile acp` | 0.2.2-rc.5 | `MARIANA_DSH_PATH` 指定 JS 入口或原生 exe，`MARIANA_DSH_MODEL` 选择会话模型 |

`MARIANA_ACP_ROOT` 是包含 `node_modules` 的绝对路径。未指定时从桥接脚本旁查找。DSH 也会查找 Windows 用户全局 npm 安装。不要把指向脚本的 `.cmd`、`.ps1` 当作原生可执行文件。模型设置仅适用于会话建立后引擎公布的选项，设置错误会失败，不会自动改用其他模型。

```powershell
$env:MARIANA_NODE = (Get-Command node.exe).Source
$env:MARIANA_ACP_ROOT = 'F:\rowboat\apps\x\packages\core'
# 当本机安装了 Claude Code 原生程序且需要指定它时
$env:MARIANA_CLAUDE_PATH = (Get-Command claude.exe).Source
$cli = '.\build\vs2022\bin\Debug\agent-acp.exe'
& $cli --probe codex
& $cli --probe claude-code
& $cli --probe dsh
```

`--probe` 只执行 ACP v1 初始化及适配器身份核对，无法证明模型或账号可用。以下命令会创建新会话并发送文本，可能产生模型费用。`--check` 要求模型返回 `READY`。`--run` 从标准输入读取一次 UTF-8 任务。不要在输入中提供密钥。

```powershell
& $cli --check codex
& $cli --check claude-code
& $cli --check dsh
'Return the uppercase form of sample.' | & $cli --run dsh
```

如果本地 Codex 默认模型和当前账号不兼容，可为**当前 PowerShell 进程**设置 `$env:MARIANA_CODEX_MODEL`，值必须是该引擎提供的模型 ID。联调使用的示例为 `'gpt-6.1-terra[low]'`。如果创建会话失败，先检查对应引擎的登录、默认模型和服务授权。桥接层只返回简短错误类别，避免转发完整诊断或凭据。

## 3. 运行真实工单

```powershell
# 三种引擎各执行一项任务
& $cli --team .\resources\acp-team.json

# 仅需 Codex 和 DSH，两个 Codex 岗位分别创建会话
& $cli --team .\resources\acp-team-codex-dsh.json
```

两个文件都是示例宿主的岗位映射。`schema_version` 固定为 1，`qa`、`lead`、`builder` 各选择上表的引擎 ID。没有程序路径、命令行或凭据字段。原有 `resources/team.json` 用于离线团队名单，格式保持不变。

示例用合成工单验证传递顺序。QA 返回 `abc`，复核员转大写得到 `ABC`，交付员反转得到 `CBA`。每一步必须通过当前工单、修订、交付物、决定和凭据校验。失败不会自动换引擎或重新付费执行。这个测试没有读取实际项目、检查文件或构建软件。

## 4. C++ 宿主接入

已有的 `Bind` 和 `ReplaceBindings` 内部包装原生 Agent，原来的 `CommandResult::turn` 可继续访问。宿主也可以用 `BindEndpoint` 逐个接入，或调用 `ReplaceEndpoints` 在 World 空闲时整组切换。混合部署示例如下，假定 `world`、`localReviewer` 及可信绝对路径已由宿主提供。

```cpp
#include <agent/connectors/acp_endpoint.h>
#include <agent/orchestration/agent_world.h>

using namespace agent::connectors;
using namespace agent::orchestration;
std::vector<AgentWorld::EndpointBinding> members;
members.push_back({"lead", MakeRuntimeEndpoint(std::move(localReviewer))});
members.push_back({"qa", MakeAcpEndpoint({AcpEngine::Codex, node, bridge, workdir, "Review the supplied text."})});
if (!world.ReplaceEndpoints(std::move(members)))
{
    throw std::runtime_error("team activation failed");
}
```

- `node`、`bridge`、`workdir` 应通过 `std::filesystem::canonical` 解析。安装包中的脚本为 `share/agent-core/acp/bridge.mjs`、同目录的 `engines.mjs` 及三个 `native-*.mjs` 文件。宿主链接 `agent_connectors`、`agent_orchestration`、`agent_runtime` 和 `agent_core`。静态绑定成功只表示端点配置已安装，可用性需要单独验证。
- 自定义外部成员实现 `AgentEndpoint::Execute(const EndpointRequest&)`。World 把命令交给宿主队列，调用方应在工作线程执行 Job。同一个端点串行，不同端点可并发。请求带命令 ID、目标、输入、剩余超时和停止令牌。取消后端点必须尽快退出。外部成员返回 `EndpointResult` 的状态、正文或错误，`turn` 留空。
- 宿主先判断 `CommandResult::status`，成功后通过 `Content()` 读取回答，再做业务验收。命令受理、幂等、取消、实体换代和迟到结果处理沿用 [AgentWorld 契约](agent-world.md)。原生会话可保留历史，当前 ACP 端点每条命令使用独立进程和会话，后续任务必须显式携带上下文。
- 该连接器仅支持可信环境中的文本任务。每个示例岗位使用独立临时目录，不提供 MCP 服务，拒绝 ACP 权限请求，普通 ACP 模式检测到工具调用就终止本次执行。原生协作只允许本节下方列出的委派操作。适配器、自带工具和用户级配置仍可能拥有本机权限。进程树清理不提供系统权限隔离。需要强隔离时请在受限系统账号或专用环境运行。
- 输入连同岗位指令限 128000 个 UTF-8 字节。协议流限 2000000 字节，只保留最终文本消息，忽略思考片段和其他会话。进程取消或到期时关闭对应 Windows Job，结束该任务的本地进程树。远端已计费或已生效的操作无法自动撤回。

## 5. 引擎内的原生协作

Hub 中共享档案的 `nativeTeam` 默认为关闭。获准委派时，宿主向连接器传递开关，引擎路径和模型只能由服务启动环境指定。以下版本是本机联调记录。更新 CLI 后如事件格式发生变化，应先运行 [真实检查](hub.md) 验证。

| 引擎 | 启动方式 | 完成条件 |
| --- | --- | --- |
| Codex 0.164.0 | `MARIANA_CODEX_PATH` 指向原生 exe，或从 `MARIANA_ACP_ROOT`、Windows 用户全局 npm 安装查找 `@openai/codex`。使用 `codex exec --json --ignore-user-config --sandbox read-only` | 校验本次线程和工作目录对应的 CLI 会话记录，配对两次 `spawn_agent` 的返回值和两条来自相应子 Agent 的完成事件 |
| Claude Code 2.1.323 | 将 `MARIANA_CLAUDE_PATH` 设为 `claude.exe` 的绝对路径，使用 `--print`、`--agents` 和受限的前台 `Agent` 工具 | 两个预定义角色的工具调用、任务启动及成功返回须一一对应，子 Agent 不得使用工具。交互式 [Agent Teams](https://code.claude.com/docs/en/agent-teams#enable-agent-teams) 需要交互会话，本服务使用非交互子 Agent |
| DSH 0.2.2-rc.5 | 使用上表的 ACP 入口，通过 `--patch` 仅为本次启动加载插件 | 在 `agentTeams` 中创建两项任务，经 `subagents.startActivation` 启动两名子 Agent。核对各自领取、完成时的负责人和任务版本，以及对应会话中的开始与结束事件 |

设置 `MARIANA_NATIVE_CODEX_MODEL` 或 `MARIANA_NATIVE_CLAUDE_MODEL` 可以单独为原生模式选择模型。未设置时分别沿用 `MARIANA_CODEX_MODEL`、`MARIANA_CLAUDE_MODEL`。DSH 使用 `MARIANA_DSH_MODEL`。均未指定时由对应 CLI 决定。引擎名表示执行程序，实际模型和提供方取决于本机配置。Codex 使用本地登录并保存 CLI 会话，DSH 按本机配置记录会话与任务板，Claude Code 本次调用关闭会话持久化。

原生委派只用于文本工作。每次限定一个主 Agent 和两个直接子 Agent。`EndpointResult` 和 `CommandResult` 在回答正文之外携带 `native_team`，其中仅有两个子 Agent 标识的 SHA-256 摘要前 12 个十六进制字符。摘要用于在本次运行中区分子任务，不能独立证明答案质量。连接器核实事件，宿主再检查回执和工单契约，完成后才能解锁后续工单。模型文本中的同名字段无效。宿主不支持、引擎不可用、回执缺失及任务取消均不会触发普通模式重试。

## 6. 共享档案和多层协作

在 [Hub 子团队](hub.md#配置子团队) 中，每个节点使用独立的 Agent 档案和执行端点。档案用 `subteam` 数组引用直属成员 ID，`model` 可省略。`agent.list` 的 `revision` 包含所有下级配置，`parents` 列出直属上级。资料绑定仍按各自档案 ID 存储，发送时由单独的 `contextRevision` 校验。

| 操作 | 校验 |
| --- | --- |
| 保存档案 | 对所有受影响的上级检查层数、节点数、循环、重复成员、模式与引擎兼容性。档案有上级引用时不可删除 |
| 单聊 | 指定模型或存在子团队时，`chat.send` 要携带会话返回的 `agentRevision`。外部子团队还需要 `confirm: true` 和 `confirmDelegation: true` |
| 项目 | `project.approve` 携带原方案版本及相应外发确认。外部助理拟单时选择了模型，需要用 `plannerModel` 核对拟单引擎的选择 |
| 执行 | Host 使用受信任的档案展开子团队。下级仅接收任务字段和自己的参考资料，直属报告通过 `reports` 交给上级。根节点保持工作流原有的交付协议 |
| 完成 | `delegation.members` 按先序列出下级，`delegated` 由宿主按后序写入。Hub 核对 ID 和顺序，缺失或不匹配时不接收交付 |

配置的 `model` 优先于默认值，仅对本次引擎进程生效。普通 ACP 会话按引擎公开选项选择。DSH 的 `provider/model` 只匹配目录中对应的提供方与模型组合。Claude Code 在启动时需要模型提示，适配器公布选择项后再次校验。模型 ID 限 128 个字符，以字母或数字开头，可包含 `._:/+[]-`。参数不能指定命令、程序路径或凭据。

每个子团队由一个复合端点执行。默认在同一工作线程中逐个运行子节点。多个独立岗位仍可并发。节点收到的停止令牌和剩余时间来自同一工单，每次模型调用最多 120 秒，整棵树最多 600 秒。子报告上限为 8192 个 UTF-8 字节。中断、超时或报告为空会阻断后续汇报，已产生的费用无法撤销。

## 7. 主管决策和定向重做

宿主通过 `capabilities.autonomous` 声明支持。给有直属成员的档案设置 `autonomous: true` 开启[自主派工](hub.md#自主派工与复审)。开关默认关闭，根节点和中间主管分别配置。外部团队内任一主管开启时，`chat.send` 或 `project.approve` 还要传 `confirmAutonomous: true`。这项确认涵盖候选范围内的规划、复核和一次退回。原有外发、委派、资料和版本检查全部保留。

| 环节 | 输入与约束 |
| --- | --- |
| 规划 | 由主管自己的引擎和模型处理。仅传任务原文、可用的目标和验收要求及直属成员的编号、姓名与能力标签。返回 `jobs` 数组，每项含 `member`、`goal`、`after`。编号从 1 开始，每人至多一项，只能依赖前面已选成员。空数组表示主管自办 |
| 调度 | 每棵任务树最多并发 4 个工作线程，逐批执行依赖已满足的任务。成员仅从 `dependencies` 获取显式指定的同级报告。不会把这些报告透传给自己的下级 |
| 审核 | 主管在独立会话中看到本轮目标、分工和最新报告。可返回 `accept` 或 `revise`。后者指定一位已接单的成员和修改意见。分工目标和修改意见各限 512 个 UTF-8 字节 |
| 重做 | 被退回者收到 `previousReport` 和 `feedback`，下游只收到更新后的依赖报告。重做复用原分工及下级已交付的报告。复审仍退回时停止 |
| 汇总 | `reports` 含直属成员名称和最新报告。开启自主派工的主管另收到各项的目标、依赖人名、执行次数及审核结果。最终交付仍须满足原单聊或工单协议 |

成功时 `coordination.decisions` 按主管记录实际分工。`owner` 为空字符串表示根节点，其他值为该主管的档案 ID。每项 `jobs` 记录 `agentId`、`goal`、`after`、`attempts`，直接被退回的项还含 `feedback`。这里的成员引用已转换为档案 ID。`delegated` 只列实际执行的下级，按原树后序排列。Hub 根据批准的成员树复核选人、依赖、重做范围和完成顺序，校验通过后才展示协作记录。模型交付正文无法替代这些宿主字段。

无效计划、无效审核、复审再次退回和无效子报告分别对应 `assignment_invalid`、`review_invalid`、`rework_limit`、`dispatch_report`。引擎失败、取消或超时不会触发自动重做。

## 8. 子任务进度通道

Hub 启动子进程时设置 `MARIANA_HUB_PROGRESS=1`。支持的宿主返回 `capabilities.progress`。默认启动宿主仍为每个请求输出一行回复。开启推送后，执行线程可在请求之间或回复之前额外输出 `{ "progress": { "id": "...", "command": "...", "target": "...", "event": {} } }`。每帧完整写入一行，进度与命令回复分开处理。

Hub 以运行实例、命令和岗位匹配已批准的执行范围。每轮团队对话或每张工单各有独立的 `progressId`。根节点的 `agentId` 为空字符串。自定义子团队使用档案 ID。普通工单和原生协作分别由宿主的 `orderProgress` 和 `nativeProgress` 能力标志控制。

校验通过后，Hub 为事件记录接收时间 `at`，并分配两个从 1 开始的序号。`seq` 在各自通道内连续，供前端判断快照新旧。`ordinal` 在同一次执行的所有工单间递增，用于合并并行事件。同一毫秒内收到的多条消息也能按接收顺序回放。不同轮次的序号互相独立，旧记录缺少 `ordinal` 时按时间稳定排序。

| 事件 | 含义 |
| --- | --- |
| `planning`、`assigned` | 开始规划、指派成员。派工可包含分工目标和同级依赖 |
| `started`、`reported` | 开始工作、提交报告。第二轮工作标为 `attempt: 2` |
| `reviewing`、`returned`、`accepted` | 主管审核、退回指定成员并给出反馈、审核通过 |
| `synthesizing` | 主管整理交付，仍须通过单聊或工单的最终校验 |
| `failed`、`cancelled`、`rejected` | 执行失败、取消或工单被拒绝。已关闭的进度通道丢弃迟到事件 |

原生协作中，连接器仅在宿主订阅时向桥接进程传入 `progress: true`。桥接器在最终响应前可按行写入 `started` 和 `reported`。标识格式为 `native/<12 位十六进制摘要>`。Claude Code 通过任务启动与工具结果事件确认，DSH 通过本轮受限插件事件确认，Codex 增量读取匹配本轮线程和工作目录的日志，并在结束时核对完整记录。Hub 收到每名子 Agent 的启动事件才显示该人的派工和执行，不会提前生成预期成员。

原生进度流只接受两名成员各一次启动和一次反馈。收到进度后，完成回执必须与已观测的两人匹配。旧版桥接器可以仅返回最终回执。普通工单的 `reported` 表示已提交给宿主，最终是否交付仍由原协议判定。

浏览器向同源 `POST /progress` 提交 `{"op":"progress"}`，使用与 `/api` 相同的 JSON 请求头、Origin 和 `X-Hub-Token`。响应为 `application/x-ndjson`，每个非空行包含 `progressId` 和该工单到当前为止的 `progress` 数组，空行是心跳。连接开始时会补发活动记录，后续按事件更新。每个标签页共享一个连接，按序号去重。慢连接合并同一工单的快照，断线后可重新订阅，常规状态查询也会携带当前进度。最终状态、完成回执和审批仍由原有请求流程决定。

工作台额外传入 `"watch":true`。这种订阅在连接时还会收到同次执行中已结束工单的记录。Hub 写盘成功后可发送独立的 `{"sync":"chat"}` 或 `{"sync":"project"}` 提示。前端在连接建立和收到提示时，通过相应的 `chat.list` 或 `project.list` 补查正在跟踪的执行。提示内不携带任何交付正文，不能据此将状态改成成功。写入失败后再次保存时会沿用已冻结的进度记录，避免重发事件。

独立演练脚本设置 `MARIANA_OFFLINE_WORK_MS` 模拟离线成员的工作耗时。仅接受 50 到 3000 毫秒的整数字符串，其余值和未设置时都不等待。等待由工作线程处理，遵守取消信号和剩余超时，不改变推送通道和外部模型的执行。
