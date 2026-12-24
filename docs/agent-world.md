# 运行事件驱动的多 Agent 协作

可选库 `agent_orchestration` 提供实体、规则和会话调度。完整目标见[架构方案](agent-world-design.md)。单 Agent 宿主仍可只链接 `agent_runtime`。

[Mariana Hub](hub.md) 提供同一事件机制的图形入口。使用 `/plan org <文件>` 和 `/team create <名称> org <文件>` 可在 CLI 运行从 Hub 导出的可配置顺序工作流。以下为原有的三岗评审预设。

## 用 CLI 创建团队、派单和查看状态

启用 `AGENT_CORE_BUILD_ORCHESTRATION` 后，从仓库根目录运行下列命令。团队入口可以独立使用，无需配置单 Agent 的 API Key。

```powershell
cmake --preset vs2022 -DAGENT_CORE_BUILD_ORCHESTRATION=ON
cmake --build --preset debug --target agent-cli
.\build\vs2022\bin\Debug\agent-cli.exe --team --script .\resources\team-demo.txt
.\build\vs2022\bin\Debug\agent-cli.exe --team
```

第一条 CLI 命令运行[离线脚本](../resources/team-demo.txt)。第二条进入交互模式。也可在已有的普通聊天终端中输入以下命令。两种入口共用团队命令处理器，普通文本聊天仍由原单 Agent 处理。

```text
/plan offline
/team create studio offline
/dispatch guide check-links 检查使用指南的链接
/dispatch faq check-links 检查 FAQ 的链接
/status
/event available qa check-links
/wait
/status guide
/status faq
/exit
```

`/dispatch` 后两张工单都在等待方法。`/event available` 会唤醒所有符合条件的工单。同一成员串行执行，不同成员可以并发。即使终端停在输入提示符，后台仍会继续执行。离线模式用脚本模型核对三个岗位间的凭据，只演练交接，不访问输入中提到的文件或链接。

```text
task=guide stage=done method=check-links
  input="检查使用指南的链接"
  guide/1/verify member=qa state=succeeded
  guide/1/review member=lead state=succeeded
  guide/1/build member=builder state=succeeded
  result="simulated:检查使用指南的链接"
```

| 命令 | 作用 |
|---|---|
| `/plan` | 查看当前计划。没有团队时预览默认离线部署。`/plan offline resources/team.json` 和 `/plan acp resources/acp-team.json` 只检查配置，不创建会话。开启装配库后还支持 `/plan workspace` |
| `/team create <名称> [模式] [文件]` | 默认 `offline`。开启装配库时可指定离线名单。`acp` 要求显式提供引擎映射文件。含空格的路径可用双引号包围，相对路径从当前进程目录解析 |
| `/team show`、`/team close` | 查看成员计划或关闭当前团队。每个终端同时保留一个团队，关闭时取消尚未结束的任务并回收执行资源 |
| `/dispatch <工单ID> <方法> <任务正文>` | 提交一张工单，正文保留内部空格。相同 ID 和内容再次提交会返回 `duplicate`，同 ID 改内容会报错。返工可用新 ID |
| `/event available <QA> <方法>`、`/event unavailable <QA> <方法>` | 上报或撤销检查方法。只接受名单中的 QA，不能伪造验收结果。能力也可先于任务到达 |
| `/event withdraw <工单ID>`、`/cancel <工单ID>` | 撤回指定工单，不影响其他工单。无法撤销已完成的外部操作 |
| `/status`、`/status <工单ID>` | 查看团队、QA 能力和所有工单，或查看单张工单的输入、当前执行者、最近 16 条命令终态和最终结果 |
| `/wait [毫秒]` | 等到调度器没有待执行的工作，默认 30000，范围 1–600000。等待外部事件的工单可继续处于 `waiting`。交互模式超时后可查询或取消 |
| `/help`、`/exit` | 查看帮助或退出。退出时释放团队，状态不跨进程保存 |

**读取状态时先看工单阶段**。`waiting-for-method` 表示缺少合格成员，`waiting-for-capacity` 表示队列容量不足。`verifying`、`reviewing` 和 `building` 对应验证、复核和交付。命令执行成功后还要做业务验收，最终工单可能是 `done`、`rejected`、`withdrawn` 或 `failed`。`scheduler=idle` 仅表示当前没有可执行工作。

**运行脚本**。使用 UTF-8 编码，每行一条命令，允许空行和以 `#` 开头的注释。请在触发事件后显式写 `/wait`，再查询结果。脚本退出码 0 表示任务已完成或显式撤回，1 表示有未完成、失败或拒绝的任务，2 表示命令、文件、启动或等待出错。遇到命令错误立即停止并关闭团队。团队名称、工单 ID 和方法名最长 128 字符，允许英文字母、数字、点、下划线和连字符。任务正文上限 8192 个 UTF-8 字节。每个团队保留最多 32 张工单，包含已结束工单。

**真实模型**。请先按[连接器说明](agent-endpoints.md)配置引擎，确认每个成员的账号和模型可用。`/team create lab acp resources/acp-team.json` 使用 Codex、Claude Code、DSH。也可运行 [Codex 与 DSH 双引擎脚本](../resources/team-live.txt)，这会把任务文本和前序回答发送给外部引擎，可能产生费用。示例仅支持文本任务，外部进程的权限边界见连接器说明。

```powershell
.\build\vs2022\bin\Debug\agent-cli.exe --team --script .\resources\team-live.txt
```

## 运行独立的离线示例

从仓库根目录使用 Windows PowerShell 和 VS 2022 工具链，不需要 API Key、网络或外部消息服务。

```powershell
cmake --preset vs2022 -DAGENT_CORE_BUILD_ORCHESTRATION=ON -DAGENT_CORE_BUILD_ASSEMBLY=ON
cmake --build --preset debug
.\build\vs2022\bin\Debug\agent-team-demo.exe
ctest --preset debug -R 'agent_(orchestration_tests|team_demo|market_demo|team_config|assembly_tests|workspace_plan)'
```

正常输出如下。若没有进入等待、重复派单、无法完成或回合数量不符，程序以非零码退出。

```text
order-12 v7 waiting for check-links (0 model calls)
qa verify -> pass
lead review -> approve
builder build -> done
order-12 v7 complete (3 agent turns) built:guide-v7.md
```

[示例入口](../source/hosts/team/src/main.cpp) 用脚本发布交付和能力事件，三个岗位各有独立的 `Agent`、`AgentSession` 和 `AgentRunner`。每项工作实际调用 `Send`。模型由确定性 `ChatModel` 代替，主循环手动执行排队的 Job。它验证事件交接和证据传递，未读取真实文件、检查链接或执行构建。

## 替换岗位名单

两个可选库默认均开启。使用 [team.json](../resources/team.json) 时，先查看计划，再触发同一张工单。

```powershell
.\build\vs2022\bin\Debug\agent-team-demo.exe --config .\resources\team.json --plan
.\build\vs2022\bin\Debug\agent-team-demo.exe --config .\resources\team.json
```

名单使用 `schema_version = 1`，`verifiers` 至少一名，`reviewer` 和 `builder` 各一名。成员 ID 全局唯一，只允许英文字母、数字、点、下划线和连字符。名单只声明岗位，能力由事件上报。示例只向第一名 QA 上报 `check-links`，因此四个成员中有三个收到任务，执行顺序为 `qa-west → release-lead → docs-builder`。

[TeamPlan](../source/hosts/team/src/team_plan.cpp) 使用宿主登记的模型和校验器工厂。预览不创建实例。激活要求 World 空闲且团队名单一致。任一成员创建失败会释放本次已创建的实例，旧会话继续可用。详见[装配说明](agent-assembly.md)。

## 一张工单怎样推进

| 宿主输入或执行结果 | [ReviewTeam](../source/hosts/team/src/review_team.cpp) 的处理 |
|---|---|
| `DeliverySubmitted` | 记录作者、方法、交付物与修订。若 QA 尚未具备方法，工单等待，此时调度器可以完全空闲 |
| `MethodAvailable` | 复查授权岗位和方法。先上报能力再提交交付也能开始。重复上报不增加验证次数 |
| `MethodUnavailable` | 撤销当前所需能力时取消旧验证，换用新的尝试 ID 再匹配。旧结果不会解锁复核 |
| QA 返回 `pass` | 检查返回值中的工单、修订、交付物和非空凭据，将本次凭据传给负责人 |
| 负责人返回 `approve` | 只有通过复核才把负责人的凭据交给下游 Agent。模型调用成功但回答 `reject` 属于业务拒绝 |
| 下游返回 `done` | 收尾工单并保留结果。任何阶段都不能用旧版本的结果推进新修订 |
| `DeliveryWithdrawn` 或更高修订 | 取消原命令，清除当前关联。旧命令仍会结算，已完成的会话历史和外部动作不会因此自动撤销 |

默认名单为 `qa`、`lead`、`builder`。多个 QA 都合格时，按成员 ID 顺序选取一名，提交者不能验证自己的交付或担任负责人。队列已满时保留等待状态，在命令完成后复查当前能力。示例宿主声明评审预设，`agent_organization` 处理任务分配和验收规则，编排库不包含工单类型。同批唤醒时按进入等待队列的顺序尝试派单，每名验证成员至多登记 128 种能力。示例沿用各岗位会话历史，若修订之间也需严格隔离，宿主要为每个修订绑定独立会话。实际接入工作台时还需要由可信适配器认证来源和验证凭据真实性。

## 只有规则的 NPC

运行 `.\build\vs2022\bin\Debug\agent-market-demo.exe` 可观察[商人补货规则](../source/hosts/market/src/market.cpp)。`StockChanged` 更新库存组件，只有跨过阈值才发布 `ThresholdCrossed`。同批先缺货再恢复，两次跨越都可观察，处理建议时复查库存，生成零份建议。下一次连续缺货，最新库存为 2、目标为 12，产生一份补 10 件的建议。整个过程无需调用模型或执行真实交易。

## 宿主接入约定

使用 [AgentWorld](../source/orchestration/include/agent/orchestration/agent_world.h) 时，由宿主拥有实例和执行队列。以下示意省略 Agent 工厂。`TryPost` 由宿主提供，`qa` 是一个 `std::unique_ptr<agent::runtime::Agent>`。

```cpp
using namespace agent::orchestration;
AgentWorld world(TryPost);
world.Bind("qa/order-12", std::move(qa));
world.Subscribe<CommandResult>([](const CommandResult& result)
{
    // 此处已经能按 ID 查询终态。在宿主线程验证结果并派生后续工作。
    return Reaction::Applied;
});
auto status = world.Submit({"order-12/7/verify", "qa/order-12", "Verify revision 7"});
world.Pump();
```

- **线程归属**由宿主保证。所有 World 接口和规则在同一宿主线程调用。`TryPost` 不阻塞，接管 Job 时返回 true 并执行一次。暂时饱和时返回 false，宿主下次推进再试。抛异常按拒绝处理。执行器不能在接管工作后又报告失败。注入的时钟须单调、线程安全，在所有执行退出前有效。
- **事件**通过 `Publish(id, value)` 发布。建议用可复制、可比较且拥有数据的值类型。按受理时的类型与订阅列表分发。处理器返回 `Applied`、`Rejected` 或 `Retry`。补投只执行要求重试的处理器，后续事件可能先完成，因此处理器应复核业务版本。通过 `EventReport` 查看投递计数与最近错误。
- **命令**通过 `Submit` 定向投给已绑定的会话。宿主提供幂等键，完全相同的重投返回 `Duplicate`，同键不同内容返回 `Conflict`。会话内排队，跨会话按就绪顺序轮转。`Lookup` 返回状态快照。`ResultReport` 单独记录终态通知的投递，通知失败不会改写执行结果。
- **推进**使用 `Pump(budget)`，默认每批最多 64 项，每项是一次事件分发、完成处理、过期处理或派单。处理器要短小，禁止递归推进。宿主应持续推进，等待模型时可随主循环或定时器再试。`Idle()` 代表没有待处理的调度工作，工单仍可能等待外部条件。
- **取消和关闭**使用 `Cancel(id)` 或 `Close()`。排队中的工作可以直接取消，已交给执行器的工作通过 stop token 协作停止。实际返回前不复用会话，已返回的结果不会被迟到的取消覆盖。关闭后继续执行已接管的 Job、处理主线程工具并推进到 `Idle()`。不要让主线程阻塞等待依赖它的工具。
- **容量与恢复**由 `WorldLimits` 管理。排队、在途、命令记录、事件记录分别限额。命令终态通知独立于外部事件容量。投递中的记录可暂时为一个后继多保留一项。仅在容量不足时回收已经结束投递的记录，回收后不再去重。同一根请求派生的事件和命令共享总量限制。投递重试按批次计数，长期业务等待保存在领域状态中。

### 组件和生命周期

- `world.Entities().Create(id)` 返回包含 World ID 和代次的实体句柄。`Set`、`Read<T>` 和 `Erase<T>` 操作组件，读取返回值副本。`Query<A, B>()` 只列出同时拥有两个组件的实体，按 ID 排序。宿主在规则内按需查询。
- `Submit(command, entity)` 将命令与实体生命周期关联。`Destroy` 使旧句柄失效，通知在途工作停止，过时结果可通过 `Superseded` 识别。同名重建不会继承旧组件。已入队的普通事件也应携带原句柄，在应用时检查是否仍有效。会话绑定独立于实体，隔离会话历史需要宿主另行处理。
- 可保存 `Subscribe<T>` 返回的句柄，在两次 `Pump` 之间调用 `Unsubscribe`。丢弃句柄不会取消订阅。撤销后，尚未投递的旧通知计入投递失败，新订阅者不会收到旧通知。
- `ReplaceBindings` 在 World 开放且空闲时替换整组会话。它不会更改组件或规则。单个 `ReviewTeam` 通过 `OrderSubmitted` 和 `OrderWithdrawn` 按工单 ID 管理多个修订，`LookupOrder` 返回快照。旧版 `DeliverySubmitted` 和 `DeliveryWithdrawn` 仍作用于构造器指定的默认工单。

### 接入不同运行时

`Bind` 和 `ReplaceBindings` 继续接受原生 Agent。`BindEndpoint` 和 `ReplaceEndpoints` 允许原生与外部成员共用调度器和订阅者。先判断命令状态，再用 `CommandResult::Content()` 读取回答。只有原生回合才有 `turn`，外部结果也要经过岗位规则和证据校验。参见[统一接口和 ACP 示例](agent-endpoints.md)。

### 命令行宿主的线程交接

[WorldHost](../source/hosts/reference/src/world_host.cpp) 在专用宿主线程创建并推进 World，四个工作线程处理执行任务。输入线程通过 `Invoke` 在批次之间查询或发布事件，`WaitIdle` 在调用线程等通知。失去能力时重新匹配。下游队列满时，工单保留已经验收的凭据，在命令结算后重试。关闭时宿主先拒绝新工作，再等待取消结果和终态通知，最后回收工作线程。

### 部署边界

World 在宿主进程内管理可信输入，外部成员可在独立进程运行。当前没有持久队列或跨进程恢复。`AGENT_CORE_BUILD_ORCHESTRATION=OFF` 省略编排库、连接器及相关示例。`AGENT_CORE_BUILD_ASSEMBLY=OFF` 时，团队示例仍能无参运行，配置与预览入口关闭。两项同时关闭可继续使用原单 Agent 路径。
