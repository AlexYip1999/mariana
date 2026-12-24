# Mariana 的插件、组件与事件驱动架构

**设计提案与重构计划** · 2026-12-17 · 代码基线 `dev@f09e7ba`

**保留单 Agent 运行时，按需链接装配、编排与组织库。** 插件声明能提供什么，组件记录谁具备什么条件，规则根据事实提出行动，调度器负责让行动有序执行并收回结果。一个刺激可以只改变状态，也可以触发多个岗位协作。命令由绑定的执行端点处理，只有原生 Agent 进入 `Agent::Send()`。

本次根据 [ecs-agent、Polaris 和 SObjectizer 的源码与测试](agent-world-sources.md) 修订。关键决定是把**装配依赖、业务反馈、会话执行**分开。装配依赖必须无环，业务允许受预算约束的返工，执行只保证同一会话串行。三个项目都不作为必选依赖。

本提案细化 [框架设计 §8、§11、§12](framework.md) 中的组合、AgentManager 与 Router 规划。当前实现以[运行时契约](runtime-architecture.md)和[多 Agent 接入说明](agent-world.md)为准。本文保留完整目标和基线评审记录。

> **已完成第 1、3、4a、4b、5a、5b、5c、6、7 步及第 2 步的核心回归。** [AgentWorld](../source/orchestration/include/agent/orchestration/agent_world.h) 支持实体代次、组件查询和订阅撤销。团队示例演示能力变更和岗位改派，商人示例复用同一套机制。[装配库](agent-assembly.md) 支持静态工厂、计划预览与创建会话，团队宿主仅在 World 空闲且名单相同时整组替换会话。[统一执行端点](agent-endpoints.md)允许外部成员参与同一工单。CLI 和 Eval 已提供 `--plan workspace`。第 6 步新增[团队终端](agent-world.md)、多工单调度和线程交接测试，Eval 的加载、执行、判分与报告已拆开。第 7 步提取 `agent_organization`，由 CLI 和 [本机 Hub](hub.md) 共用组织会话。

[代码取舍](#inventory) · [目标架构](#architecture) · [插件装配](#plugins) · [组件与身份](#ecs) · [事件与命令](#events) · [场景推演](#examples) · [重构顺序](#roadmap) · [GitHub 对照](#references)

## 先看一个能验证架构的场景

程序员提交了交付物，但当时没有独立 QA 能运行指定检查。工单挂起。晚些时候 QA 获得该能力，**没有人重新发消息**，同一份交付物开始验证。验证通过后负责人复核，所有前置工单都验收通过，下游才启动。

要让这件事可靠发生，框架要回答四个问题。

| 问题 | 负责部分 | 例子 |
|---|---|---|
| 可以部署什么能力？ | 插件与装配 | 宿主注册文档检查工具，给指定岗位授权 |
| 谁现在具备条件？ | 实体、组件和查询 | QA 在项目内、方法可用，且不是本单提交人 |
| 何时行动，谁行动？ | 事件、规则和命令 | 能力变化唤醒等待中的工单，选出一个验证者 |
| 一次行动如何完成？ | 规则处理器或现有 Runtime | 能机械检查就运行检查器，需要判断时才启动模型回合 |

**第一版验收目标**是把上述流程跑成一个可重复的离线案例，包括重复通知、撤回交付物和取消。它比先实现通用插件加载器更能验证各模块的分工。

<a id="inventory"></a>
## 1. 现有代码怎么处理

当前主路径为 [CLI 输入](../source/hosts/cli/src/run_loop.cpp#L70) → [Agent](../source/runtime/include/agent/runtime/agent.h#L51) → [Session](../source/runtime/src/agent_session.cpp#L213) → [ExecuteTurn](../source/runtime/src/turn_executor.cpp#L12) → [Runner](../source/runtime/src/agent_runner.cpp#L287) ⇄ 工具 → [事务收尾](../source/runtime/src/turn_transaction.cpp#L71)。

| 现有位置 | 取舍 | 具体变化 |
|---|---|---|
| [core](../source/core/include/agent/core) 的消息、模型、工具、取消、记忆契约 | 保留 | 继续只表达一次调用所需的能力。World、工单、引擎对象和消息总线留在上层 |
| [Agent / AgentSession](../source/runtime/include/agent/runtime/agent.h) | 保留公共入口 | 现有 Agent 内嵌一个 Session。组织中的同一岗位可对应多个这样的会话实例 |
| [AgentExecutor](../source/runtime/include/agent/runtime/agent_executor.h)、TurnWorkspace、TurnTransaction | 保留 | Executor 写暂存历史，Session 决定何时提交。业务状态另行结算 |
| [RunnerDependencies](../source/runtime/include/agent/runtime/agent_runner.h) 和 AgentRunner | 拆内部实现 | 保留显式依赖和默认 ReAct 循环。抽出请求组装、消息计量、最终回答处理。新业务能力优先走工具、上下文或外部规则 |
| [AgentProfile](../source/runtime/include/agent/runtime/agent_profile.h) | 限定职责 | 保存模型、提示词、工具白名单和单轮预算。部署清单、组织关系、事件订阅另存 |
| [ServiceRegistry](../source/runtime/include/agent/runtime/service_registry.h#L13) | 限定职责 | 只在装配时按类型解析服务。它可回退到父作用域，且修改无同步保护，不能充当可变组件仓库 |
| [ToolRegistry](../source/runtime/src/tool_registry.cpp)、[组合校验](../source/runtime/src/composition.cpp#L72)、[调度器](../source/runtime/src/tool_dispatcher.cpp#L55) | 保留并补强 | 复用工具元数据、白名单、预算与单轮去重。宿主负责确认线程调度能力与实际授权 |
| [AgentSystem / TurnEvent](../source/core/include/agent/core/agent_system.h) | 保留为观察接口 | trace、metrics 继续订阅。业务派单另有入口，不从观察事件推断交付成功 |
| [CLI 工厂](../source/hosts/cli/src/agent_factory.cpp#L71)、[Eval 装配](../source/eval/src/main.cpp#L1195)、[参考宿主](../source/hosts/reference/src/reference_host.cpp#L218) | 合并共性 | 共享工具工厂、描述符与装配校验。宿主继续拥有配置、凭据、线程、授权和 I/O |
| [四类插件](../source/plugins) 与 [模型、传输](../source/integrations) | 保留现有库 | 用注册函数适配现有实现。模型、JSONL、文件工具都可以独立选择 |
| [CLI 命令](../source/hosts/cli/src/cli_commands.cpp#L551) | 兼容扩展 | 保留现有管理命令，增加可选的定向执行入口。CLI 只是输入来源之一 |

目前 CLI 默认有三个只读工具，可选 JSONL 召回。摘要、宿主上下文、输出校验均已存在于运行时，CLI 尚未装配这三项。参考宿主可注入 ContextProvider，仍是纯 C++ 样例。重构基线中没有 UE 插件、通用业务订阅或跨 Agent 任务队列。当前代码已提供可选的进程内订阅与命令调度。

<a id="architecture"></a>
## 2. 目标架构与部署

下图箭头表示编译依赖。宿主负责选择库、注册实现并启动实例。两个新增库都可独立省略。

```mermaid
flowchart TB
    H["宿主 · CLI / Eval / UE / Server"]
    A["新增 agent_assembly<br/>能力目录、装配计划、实例校验"]
    W["新增 agent_orchestration<br/>World、组件、路由、队列"]
    R["现有 agent_runtime<br/>Agent、Session、Runner、事务"]
    P["现有 plugins<br/>工具、记忆、追踪、指标"]
    I["现有 integrations<br/>模型、HTTP"]
    C["现有 agent_core<br/>消息、调用契约、取消"]
    H --> A
    H --> W
    H --> R
    H --> P
    H --> I
    A --> R
    W --> R
    R --> C
    P --> C
    I --> C
    style A fill:#dfedff,stroke:#3977b8,color:#193450
    style W fill:#dfedff,stroke:#3977b8,color:#193450
```

- **单体嵌入**。宿主按今天的方式创建 Agent，直接调用 Send。没有 World、后台线程或全局注册表。
- **配置部署**。宿主链接 `agent_assembly`，根据可信配置构造 Agent。Eval 可以换成脚本模型，CLI 可以换工作区和工具集合。
- **事件驱动组织**。宿主链接 `agent_orchestration`，注入创建会话的函数、执行队列和时钟。函数可以使用装配层或宿主自己的工厂。World 也支持只运行规则的实体。
- **UE**。引擎拥有场景、对象和主线程。World 只接收稳定 ID 与值快照，worker 运行 Send，主线程处理引擎工具与回调。沿用 [UE 线程契约](hosts-unreal.md)，场景销毁时先停止接单再取消。

建议目录只反映新增职责。先保持已有头文件路径、命名空间与 CMake target。

```text
source/
  core/                 保持现有调用契约
  runtime/src/          抽出消息计量、请求组装、历史压缩等私有实现
  assembly/             新增，能力目录、装配计划、实例创建与校验
  orchestration/        新增，AgentWorld、实体状态、订阅规则、会话调度、命令结算
  plugins/              原有实现。新增领域规则只在有具体用例时引入
  integrations/         原有模型和网络适配
  hosts/common/         CLI 和 Eval 共享的内置工具注册函数
  hosts/cli/            命令适配、环境与授权
  hosts/reference/      主线程调度、异步执行与关闭示例
  eval/                 任务解析、执行、判分、报告
```

装配库不直接链接具体插件，编排库也不依赖装配库。宿主将模型、工具和服务工厂注册到能力目录，将领域规则和处理器注册给 World，并把按计划创建会话的函数传给 World。两组注册可以来自同一个插件，宿主只启用所需部分。这样新增响应规则无需修改 Runner，独立部署仍可由宿主提供手写工厂。

### 谁拥有状态，谁可以修改它

`AgentWorld` 是宿主持有的编排入口。每个项目或场景拥有一个实例，宿主决定何时推进、使用哪些线程以及何时关闭。以下名称标明职责，最初可以只是内部表或函数，按需公开。

| 建议名称 | 回答的问题 | 明确的边界 |
|---|---|---|
| `CapabilityCatalog` 能力目录 | 这个宿主能提供什么？ | 收录声明和工厂。替代旧规划的 `ComponentCatalog`，把“组件”留给实体数据 |
| `AgentDefinition` 部署定义 → `AssemblyPlan` 装配计划 | 想部署什么，实际选了哪些实现？ | 前者是输入，后者记录校验后的绑定。现有 `AgentProfile` 仍管单轮行为 |
| `SessionTable` 会话表 | 某岗位的某次对话由哪个实例处理？ | 管理会话键、实例与回收。实体的创建和代次归 World |
| `SubscriptionTable` 订阅表 + `ReactionRule` 响应规则 | 谁关心这个事实，当前要做什么？ | 规则读快照，返回拟议变更与命令。`AgentSystem` 继续观察单轮执行 |
| `CommandScheduler` 命令调度器 | 哪项工作现在能开始，完成后交给谁？ | 管理排队、执行配额、截止时间和结果。验收权在领域模块 |

原规划中的 `AgentManager` 和 `Router` 可以保留为宿主适配器的名字。共享库只暴露调用方需要的入口。直接使用单 Agent 的宿主无须知道订阅表、工单或队列。

<a id="plugins"></a>
## 3. 插件化解决部署与能力组合

**插件贡献工厂或规则，组件保存事实，服务持有资源。** 例如文件插件提供检查器工厂，岗位组件记录该岗位可做哪些检查，具体检查器绑定本会话授权的工作区。共享的装配逻辑从现有 CLI 工厂中提取，`cli::AgentFactory` 继续负责 CLI 配置适配。

### 3.1 两次检查和一次发布

| 阶段 | 要求 | 失败时的行为 |
|---|---|---|
| 注册与冻结 | 宿主登记提供者 ID、能力 ID、契约版本、依赖、作用域与类型化工厂。检查声明格式和注册冲突后冻结目录 | 同一注册键冲突要列出来源。允许同一能力有多个可选实现。未选插件缺少运行资源不影响当前部署 |
| 解析计划 | 只展开当前定义选择的依赖及其传递依赖。单值能力须唯一绑定，集合按 ID 去重。检查版本、资源寿命、授权和线程。按依赖稳定排序，输出只读 `AssemblyPlan` | 缺项、歧义、环及选中却不兼容的可选项均报告依赖路径。此阶段不调工厂、不连接模型、不注册订阅 |
| 准备实例 | 在隔离的作用域中装配 Profile、工具和 RunnerDependencies，调用 `ValidateComposition`。逐项核对产物类型、来源、版本和作用域。必需入口先预留并确认可用 | 每次准备成功即登记撤销操作。任一必需项失败，逆序释放本次新资源，保留当前部署 |
| 统一启用 | 单体直接交付调用者。团队的必需岗位、规则和入口全部就绪后，在 World 批次边界一次发布新绑定与订阅。按需创建的会话在首次使用前重复实例校验 | 发布失败则继续用旧部署。成功后新命令使用新绑定，旧命令按原计划排空或显式取消。按需创建失败也须结算该命令 |
| 关闭 | 停止新准入，撤销外部入口和定时器。排空或取消已受理命令，保留工具、结算与必要的内部通知通道。执行和回调退出后撤销剩余订阅、逆序释放 | 等待超时标记为仍在关闭，保留被引用的资源，报告未退出的任务和未投递事项 |

要区分部署错误和业务等待。缺少 `VerifyDelivery` 的必需处理器应拒绝部署。处理器就绪但当班 QA 都不具备指定方法，工单进入等待。配置只允许选择宿主注册的实现。首版采用静态注册和明确的契约版本，暂缓在线安装、动态库热卸载与自动求解版本。沿用[工具与密钥约束](security.md)。

### 3.2 给复核岗位装配最小能力

以下是拟议的宿主配置片段。注册表中 `tools.workspace` 可以提供三个工具，该岗位只申请其中两个。业务订阅单独交给 World。

```json
{
  "schema_version": 1,
  "definition": "reviewer",
  "executor": "react",
  "model_service": "project-model",
  "plugins": ["tools.workspace", "validation.json", "trace.local"],
  "profile": {
    "tool_names": ["read_file", "search_text"],
    "max_steps": 4,
    "turn_timeout_ms": 30000
  },
  "validator": {
    "required_keys": ["decision", "evidence"]
  }
}
```

拟议的 `/plan reviewer` 只做解析。CLI、Eval 和嵌入宿主共用一个解析函数。以下为输出节选，`@1` 表示示例契约版本。报告隐去密钥、提示正文与文件内容。

```text
reviewer   executor=react   model=project-model
tools      tools.workspace@1  → read_file, search_text    session
validator  validation.json@1  → decision, evidence        session
observer   trace.local@1                                 session
```

`list_dir` 没有出现在计划中，因为该岗位只申请了另外两个工具。若岗位明确申请却被宿主拒绝，预览应列出冲突并阻止启动。

- **装配时**由宿主解析模型服务别名，创建实例时再注入凭据。能力上限取“已注册 ∩ 宿主授权 ∩ 岗位授权”，在此范围内应用 Profile 请求。显式要求但未获授权的能力给出错误，运行中再检查实时权限。配置、订阅和模型输出都不能自行授权。
- **CLI 兼容模式**沿用 [工具开关约定](../source/hosts/cli/README.md#L116)，旧配置 `tool_names: []` 代表初始关闭。将 [开关实现](../source/hosts/cli/src/cli_commands.cpp#L265) 从恢复全部注册项改为只恢复获准集合。当前 CLI 使用 AllowAllToolPolicy，迁移时改为宿主给出的显式只读许可集合。
- **执行时**，现有 [JsonAnswerValidator](../source/runtime/src/json_answer_validator.cpp#L30) 可检查 JSON 和必需顶层字段。决策枚举、证据对应的交付版本、本人能否复核等约束由领域处理器验证，不能靠模型自报。
- **线程调度**需要额外检查。[现有组合校验](../source/runtime/src/composition.cpp#L93) 对线程亲和性只检查取值。[ToolScheduler 调用](../source/runtime/src/tool_dispatcher.cpp#L130) 没传描述符。先让宿主调度器按工具名查询冻结的描述符并选择线程，缺少目标队列时拒绝装配。审批机制落地前继续拒绝需审批的工具。
- **实例隔离**需要明确区分配置与资源。配置值作快照。只共享有明确并发契约且获授权的服务。按会话新建有状态工具、观察者和执行器，每次执行新建取消源。[工具快照](../source/runtime/src/agent_runner.cpp#L452) 仍共享工具指针，[CreateOrGet](../source/runtime/include/agent/runtime/service_registry.h#L38) 在本地未命中时会回查父表。私有实例直接调用工厂并注入，避免跨项目读取父表中的工作区。切换工作区时等会话空闲后替换组合，复用同一会话的观察者注册表。

<a id="ecs"></a>
## 4. ECS 如何筛选能响应的实体

以一个项目或游戏场景作为 `AgentWorld` 的隔离范围。第一版采用按类型存储的稀疏组件表和少量查询，支持注册、读取快照、按组件筛选和销毁。不要求每帧遍历全部 Agent。

| 概念 | 示例 | 归属与写权限 |
|---|---|---|
| 实体 Entity | 项目里的 QA 席位、商人 NPC | World 分配 `entity_id`，重建时更换 generation。一个实体可以没有模型会话 |
| 组件 Component | 能力清单、可用状态、感知结果、库存、冷却时间 | World 线程按实体读写。只放数据与资源引用，worker 只拿快照 |
| 响应规则 ReactionRule | 验证者选择、库存阈值判断、目标失效 | 按事件类型缩小范围，查询匹配的组件，产出状态变更和待派命令 |
| 服务 Service | 共享模型、时钟、任务执行器、存储 | 宿主或 World 创建并持有。长生命周期服务不保留短生命周期实体裸指针 |
| 会话 Session | 某个席位处理某份工单的对话 | 原有 Agent + Session 持有历史、Profile、执行器和记录，组件不再存一份历史 |

### 一名成员可以同时承接两张单

```text
World project-A
  Entity qa-7 / generation 3              同一岗位，共享能力与授权
    conversation order-12  → Agent A → Session S1 → Run R1、R2 串行
    conversation order-39  → Agent B → Session S2 → Run R3 可与 R1 并行
```

- `definition` 是可复用模板。组织角色、岗位实体、运行时 Agent 实例和一次执行分别标识。保留现有 `AgentId` 标识具体实例，World 维护绑定关系。
- 按 `(world_id, entity_id, generation, conversation_key)` 选择会话队列及实例。单会话串行，岗位可设并发上限。同一工单的返工是否继承历史由领域策略决定，输入修订与历史隔离单独处理。
- 长期记忆使用明确的项目、岗位或用户范围。CLI 当前固定的 `cli:default` 不能直接给多个组织共享。需要共享知识时显式授权。
- 工单的状态、版本、依赖和唯一验收记录由一个领域模块负责。接入外部工作台时，以工作台为准，本地只保留投影和关联 ID。UE 同理，以引擎对象为准。
- 只为实际用到的查询建索引。先测量大量空闲 NPC 下的扫描开销，再决定是否引入 Flecs、EnTT 或引擎自带 ECS。保持消息和会话接口独立于存储布局。

### 从可见到开工

1. **可见**。管理查询能看到暂停中的 QA。某种验证方法上线时，用 `method → waiting_orders` 和 `method → candidates` 找到受影响的工单和席位。更新组件时同步更新索引。
2. **合格**。检查项目、在岗状态、方法、独立性、授权和代次。多名候选按领域规则评分，同分时按稳定 ID 排序。要求唯一执行者的工作由一个规则负责选择并认领。
3. **就绪**。有待办且无在途执行的会话才可登记就绪。待命、等待外部条件和排队分别计数。纯规则只提出状态变更，由 World 提交，不占用会话。需要异步执行的确定性命令使用同样的串行键，按目标与业务对象分组，无需创建 Agent。

在 ECS 中，响应规则承担 System 的职责。规则只接收所需组件的只读视图，不持有 Agent 指针。规则替换通过订阅句柄提交，下次 `Pump` 起生效。当前批次固定规则和订阅版本，状态按顺序更新。撤权、实体销毁或工单作废在生效后立即阻止后续执行与结果提交。订阅快照不授予权限。

<a id="events"></a>
## 5. 刺激如何变成响应

### 5.1 输入、命令和结果

| 类型 | 语义与接收者 | 示例 |
|---|---|---|
| 事件 Event | 已经发生的事实，允许零到多个授权订阅者 | 交付已提交、验证能力变化、库存下降、定时器到期 |
| 命令 Command | 请求一个明确目标处理，必须能追踪受理或拒绝的结果 | 验证交付、复核工单、生成采购建议 |
| 命令结果 Result | 对应一次请求的执行结论，交给唯一负责结算的处理器 | 完成、失败、取消、过期、结果已失效 |
| 观察通知 TurnEvent | 描述一轮模型执行，供 trace、metrics 观察 | Turn 开始、结束、调用次数和错误码 |

用户的明确指令可以直接成为命令。环境变化进入事件入口。查询可以直接读取快照，取消通过控制接口直达运行中的任务。普通对话仍可直接使用原有 Send。

```mermaid
flowchart TD
    E["文件、时间、能力变化、其他 Agent 的交付"] --> P["事实事件"]
    P --> F["按 World、类型、权限和组件筛选"]
    F --> S["规则读取当前状态"]
    S --> N["忽略、合并或仅更新状态"]
    S --> C["定向命令"]
    H["用户命令或宿主 API"] --> C
    C --> Q["授权、去重、限流、进入会话队列"]
    Q --> D{"需要推理？"}
    D -->|否| L["确定性处理器"]
    D -->|是| T["受控输入 → Agent::Send"]
    L --> R["校验版本和证据，结算结果"]
    T --> R
    R --> B["提交状态，发布新事实"]
    B -.-> P
    T -.-> O["执行观察 → trace / metrics"]
```

事件源必须由宿主认证。消息外壳最少包含 `world_id`、`message_id`、`kind`、`type`、`schema_version`、`source`、`correlation_id`、`causation_id` 与类型化 payload。根消息无前因，派生消息沿用关联 ID 并记录直接前因。命令补充目标、会话键、操作幂等键、截止时间和预期输入版本。受理后分配稳定的 `command_id`，模型执行尝试有独立 `run_id`。同一工单可产生多条命令。

跨进程可用 JSON 表达，进程内优先 C++ 值类型。图片、文件、引擎对象通过受控资源 ID 和版本引用。声明来源和授权范围由适配器填充，不信任消息正文里的自报身份。投影进模型的信息受上下文预算和可见范围约束。

### 5.2 推荐的宿主接口

以下是拟议的宿主调用示意。事件和定向命令是两种独立入口，同一次工作只发起一次。示例在 World 所属线程调用，其他线程通过宿主投递请求，等 World 处理后才获得业务票据。

```cpp
auto publication = world.Publish(DeliverySubmitted{order, revision, artifact});
auto receipt = world.Submit(qa, VerifyDelivery{other_order, revision});
world.Pump(budget);
if (receipt.Accepted())
{
    auto state = world.Lookup(receipt.CommandId());
    if (user_requested_stop && state.Pending())
        world.Cancel(receipt.CommandId());
}
```

`Publish` 返回入口接收状态和消息 ID，能查到每个订阅的处理情况。零订阅是合法结果。`Submit` 返回受理票据或拒绝原因，受理只保证后续可以查询结论。控制请求和完成通知使用已预留的空间，不跟新请求抢队列。`Pump` 不等待模型，也禁止从规则、工具或回调中重入。

<a id="delivery"></a>
### 5.3 一条事实，多个订阅者

World 线程独占组件、队列和业务投影的写权限。每次 `Pump` 应用到期的规则变更，在时间与条数预算内处理输入和待派工作。**外部输入、撤权、撤回、取消、超时与完成共用 World 分配的单调接收序号**。分开预留容量仅保证能入队。对同一业务对象及其依赖的授权与版本按序裁决，不能让完成记录越过先到的失效记录。不同对象之间可以轮转。

规则只读快照，返回拟议变更和命令。World 校验后提交。派生事实下一批再处理，未处理记录保留。worker 调用模型和工具时不持 World 的锁。

假设交付事件有三个订阅者。A 记录审计，B 请求验证，C 刷新界面。B 选择的会话队列已满，A 和 C 仍能继续处理。

| 时刻 | A | B | C |
|---|---|---|---|
| 首次处理 `evt-42` | 已记录 | 记录等待原因，不占用认领 | 已刷新 |
| 同一 `evt-42` 再到 | 跳过 | 沿用原等待项 | 跳过 |
| 容量释放 | 无动作 | 复核版本与授权，合法才认领并入队 | 无动作 |

- 首次受理时按 `(world_id, message_id)` 保留来源、内容摘要和当时的目标清单，包括空清单。保留期内同 ID 重投复用原记录，内容或来源冲突则拒绝。订阅变化不能使旧消息变成新消息。
- 每个目标按 `(subscription_id, subscription_generation)` 记录完成、等待或拒绝。只补投未完成项。订阅撤销时显式结束该代次的等待项，旧事实不会自动交给替换后的规则。
- 按订阅和业务对象维护顺序。前项阻塞时保留后续顺序，撤回、失效和撤权由权威状态先行处理。仅明确允许只看末值的快照可以合并。库存跨阈值、审批、交付和撤回要保留变化。
- 等待记录、重试次数、保留时间和每条事实的接收方数量均设上限。入口无法预留记录时在产生任何投递前拒绝，单个订阅超出等待上限则标明失败并交领域模块处理。禁止把整条事件重新广播作为补偿。
- 业务幂等独立于投递。验证键包含项目、工单、修订、方法和尝试号，人工命令与自动派单共用。重投同一操作返回原票据，参数冲突报错，明确返工才增加尝试号。读取旧票据前仍要鉴权。

### 5.4 一条命令，从受理到结算

调度器只关注有待办的会话。每个串行键一条有界 FIFO，另有一条只存待调度会话键的就绪队列。同一个键最多登记一次。宿主提供有并发上限的执行器，空闲实体不占线程。

1. **受理**。校验来源、类型、大小、目标代次、权限、幂等键与输入版本。认领、票据、入队、结果空间和必需的后续事实存储一并预留，任一失败则全部撤销。满载时拒绝外部调用，内部规则可保留等待项。
2. **取队首**。空闲会话收到第一条命令进入就绪队尾。轮到该键时检查岗位与全局额度，不足则等待释放通知。再次检查授权、代次、业务版本和单调时钟期限。排队计入总时限，过期则直接结算。等待额度期间仍能响应取消与超时。
3. **交给执行器**。成功交接才归还排队名额，保留占用与结果名额。暂时无法接收则保留原队首与票据，永久拒绝则结算失败。只有推理命令才创建 [RunOptions](../source/runtime/include/agent/runtime/agent_profile.h#L40)，分配独立 `run_id` 和取消源，超时取剩余时间与 Profile 上限的较小者。[TurnTransaction::Start](../source/runtime/src/turn_transaction.cpp#L62) 会追加 User 消息，内部状态通知不写入对话。
4. **收回结果**。worker 送回结果或异常。World 核对运行标识、版本、权限和证据，先将业务变更、终态和待发布事实一起提交，再通知等待者。必需事实先存入本命令预留的有界记录，入口满时按原消息 ID 延后投递。无需占着执行槽等订阅者。规则异常也要明确结算失败。
5. **轮转**。实际执行退出、结果处理完成，才归还会话和并发额度。仍有待办的会话重新排到队尾。单工作槽下依次收到 A1、A2、B1，若 A、B 都就绪，开工顺序为 A1、B1、A2。并行时不保证跨会话的完成顺序。

`Queued → Running → Succeeded / Failed / Cancelled / Expired / Superseded`。排队中的命令也可直接失败、取消、过期或失效。每张票据只写一次终态。执行成功可表示拿到了“检查未通过”的有效报告，业务验收仍由授权者决定。

| 边界 | 处理要求 |
|---|---|
| 等待与查询 | 多个等待者和完成后才查询的调用者在保留期内看到同一结果。等待者超时只结束本次等待。活跃票据不能被淘汰，保留期后不承诺去重，重要验收另存业务记录 |
| 取消与完成竞争 | 按接收顺序裁决。排队可立即取消。运行中先记停止原因并请求 stop，执行返回后按首个有效原因结算，期间继续占用执行槽。已提交终态不可改写。外部操作无法确认时另标待核对 |
| 旧定时器或结果迟到 | 核对实体代次、命令、尝试、运行 ID 和当前截止点。计时信号只提示复查。结果处理时即使计时信号尚未到达也要检查期限。已撤回版本不能推进业务，旧执行仍须释放自己的资源 |
| 一条链触发自身 | 根请求持有共享的派生总数和模型调用预算，各分支共同扣减。单条分支另限深度与期限。只对有效状态变化派生，超限停止并记录原因 |
| 工具产生副作用 | [单轮重放缓存](../source/runtime/src/tool_dispatcher.cpp#L72) 只在同一轮内按调用 ID 去重，并核对工具名和参数。超时或回滚不能撤销已发生的操作。结果不确定时先查询外部回执或人工核对，禁止盲目重试 |
| 进程重启 | 首版内存队列只在进程存活期内有效。需要跨进程恢复时用业务库事务保存工单、已处理键与待发布事件，重启后重发并由消费者去重。JSONL 记忆和 trace 均不充当工作队列 |

### 5.5 为什么不能把 OnTurnEnded 直接连到下一个 Agent

- [SessionLease](../source/runtime/src/agent_session.cpp#L215) 一直持有到 Send 返回。同步结束回调中再次调用同一会话会得到 Busy。预检失败和 Busy 还会提前返回，没有匹配的结束通知。
- [TurnEvent](../source/core/include/agent/core/agent_system.h#L13) 不含回答与交付物，[SystemNotifier](../source/runtime/include/agent/runtime/system_notifier.h#L26) 会隔离观察者异常。用它派单，失败可能无人知晓。
- 调度器以 `AgentRunResult` 或异常为准。意外 Busy 作为调度冲突记录并显式失败，不能同步循环重试。UI 的迟到回调可以丢弃，票据结算不能依赖 UI 取队列。
- [历史提交规则](../source/runtime/src/turn_transaction.cpp#L13) 允许某些失败保留用户输入和已完成工具批次。业务拒绝或作废也不会自动撤销已提交的会话历史。修订隔离严格的任务为新版本新建会话，避免历史污染。

<a id="examples"></a>
## 6. 用两个场景验证通用性

### 6.1 虚拟组织：等待中的验证任务被能力变化唤醒

借鉴 Rowboat 工作台当前代码中能力上报、挂起恢复、独立复核和依赖推进的逻辑。以下事件名为 Mariana 的示例。接入现有 Harbor 时，保留其真实派单、权限和验收权，适配器只将已分配的执行请求交给本地 Agent。独立部署才由本地领域模块维护工单，避免双方重复派单。

```mermaid
sequenceDiagram
    participant P as 提交者
    participant W as 工单规则与状态
    participant Q as 独立 QA
    participant R as 负责人
    participant D as 下游岗位
    P->>W: DeliverySubmitted，版本 7
    W->>W: 无合格验证者，挂起并按方法索引
    Q->>W: VerificationMethodAvailable
    W->>W: 检查岗位资格、版本和未关闭的分支
    W->>Q: VerifyDelivery，版本 7
    Q-->>W: 验证凭据
    alt 已撤回或版本变化
        W->>W: 旧结果留痕，禁止推进
    else 凭据有效且检查通过
        W->>R: ReviewDelivery
        R-->>W: 复核决策和依据
        W->>W: 校验权限，记录验收结论
        opt 已验收且下游全部依赖满足
            W->>D: StartWork
        end
    else 验证不通过
        W->>W: 记录失败，按规则返工或请求人工决定
    end
```

示例输入是 QA 获得某个方法的事实，**没有指定应执行哪张单**。派单规则按项目和方法查询等待项，逐单核对版本、权限、独立性与任务状态。

```json
{
  "world_id": "project-A",
  "message_id": "evt-42",
  "kind": "event",
  "type": "VerificationMethodAvailable",
  "schema_version": 1,
  "source": "host.capabilities",
  "correlation_id": "registration-8",
  "causation_id": null,
  "payload": {
    "entity_id": "qa-7",
    "generation": 3,
    "method": "check-links"
  }
}
```

工单 12 已挂起，输入修订号为 7。匹配到 qa-7 后，一次性完成唯一认领和 `VerifyDelivery(order-12, 7, check-links)` 入队。恢复任务时保持原任务的关联 ID 和剩余业务预算，另记唤醒消息 ID。若方法先到、交付后到，提交时也查询当前能力，得到同样结果。

一次事件唤醒多张单时，按稳定的工单 ID 分批扫描等待索引，保存本次扫描范围和游标。每项按工单、修订、方法与尝试号独立记录派单进度。前两单成功、第三单队列满时，保留第三单等待项并继续第四单。等待项也满则停在第三单，容量恢复后从该处续扫。新到工单走提交时的能力查询。

CLI 使用 `/dispatch order-12 verify <任务正文>` 提交请求。`/event available qa-7 verify` 可以唤醒多张工单。命令行仅允许上报或撤销 QA 方法、撤回工单，无法直接发布任意事件或伪造执行结果。

再考虑一次撤回。qa-7 开始验证 v7 后，提交人撤回 v7 并提交 v8。World 先阻止 v7 的后续认领，再请求停止在途任务。v8 使用新幂等键。若共用会话，v8 等旧执行退出。需要历史隔离则分配独立会话，仍受岗位并发上限约束。即使 v7 回报通过，也只收尾旧票据，复核者只看到 v8 的有效凭据。

### 6.2 游戏世界：同一刺激可以有不同响应

商店库存变化由引擎产生。库存系统直接更新快照，UI 订阅者刷新显示。商人只有在库存从阈值以上降到阈值以下、没有在途采购且冷却结束时才做决策。固定补货规则可以直接生成采购命令，需要比较供应商时才调用模型。其他 NPC 不收到工作。

执行完成后主线程复核商人是否仍存在、库存版本和资金是否有效。场景切换或库存已恢复时作废建议。业务组件、订阅和处理器更换即可复用上一场景的队列、预算和会话执行，不向 Runner 添加游戏字段。

<a id="roadmap"></a>
## 7. 分批重构与回退方案

下面按可以独立评审的改动排序，序号只表示依赖顺序。建议把原 F4 里的**最小静态工厂**提前给 CLI 和 Eval 共用，把 F3 的调度方案先放到离线测试里验证。F2 的 UE 主线程接入可独立推进。动态插件 ABI、跨进程调度与持久恢复仍留到有交付需求时。

| 顺序 | 改动与代码落点 | 验收条件 | 回退方式 |
|---|---|---|---|
| 1. 保护数据 | 先在 [JSONL 用例](../tests/jsonl_memory_store_test.cpp) 固定未知操作和无换行尾行，再改 [ReplayFile](../source/plugins/memory/src/jsonl_memory_store.cpp#L375) 与 [文件替换](../source/plugins/memory/src/jsonl_memory_store.cpp#L677) | 完整但不支持的记录报错且原件不变，已知截断可恢复。模拟替换失败，重开后原记录仍在 | 不改日志格式。自动修复拿不准时保留原件，禁用自动压缩 |
| 2. 固定单轮语义 | 补 [Runtime](../tests/runtime_test.cpp)、[摘要](../tests/session_memory_test.cpp)、[校验器](../tests/validator_test.cpp) 和 [参考宿主](../tests/host_reference_test.cpp) 回归，再逐个修正 | 通过下方单轮回归表。此步不引入 World | 按问题分提交，纯代码搬迁与行为修复分开 |
| 3. 消除重复装配 | 在 [共享 ToolCatalog](../source/hosts/common/src/tool_catalog.cpp#L102) 与 [Eval](../source/eval/src/main.cpp#L1195) 之间共享内置工具工厂。先用具名函数，再按实际依赖补冻结目录 | 两个入口三工具的名称、线上 Schema、描述符一致。初始关闭后可用 `/tools on` 恢复，未授权工具始终不可用 | 保留宿主原有工厂外观，改回原入口即可 |
| 4a. 跑通定向命令 | 新增可选 `agent_orchestration`。先用手写工厂、两个会话和手动执行器实现 Submit、Cancel、Lookup、Pump | 不依赖 ECS 或模型，驱动排队、轮转、取消、异常与迟到结果。所有受理票据均可查 | 关闭可选目标，原 Agent 可单独编译运行 |
| 4b. 让事实触发协作 | 新增订阅表、等待索引和工单规则，接入脚本模型。按提交、QA、负责人、下游计数器走完整流程 | 缺方法时零推理，补能力后只派一次。部分投递失败可恢复，复核前下游启动为零 | 暂停自动规则，保留经授权的定向命令 |
| 5a. 提取通用组件 | 用库存阈值案例复用同一调度器，只提取两例共用的实体标识、组件查询、订阅和生命周期 | 工单与游戏类型留在各自模块。增加规则不改 Runner，空闲实体无需遍历 | 退回领域自有索引，保留命令契约 |
| 5b. 提取装配层 | 将第 3 步工厂适配到可选 `agent_assembly`，实现能力目录与解析预览。宿主协调成组启用 | 同一定义经 CLI 和 Eval 解析产生一致绑定。工厂少产出一项或最后一个成员失败时，旧部署照常工作 | 直接注入原手写工厂，编排库不依赖装配库 |
| 5c. 统一执行端点 | 保留原生绑定接口，将独立智能体接到 `AgentEndpoint`。适配器独立管理进程、协议和会话 | 原生与模拟外部成员传递凭据，外部结果不伪造原生回合。ACP 离线测试覆盖三种引擎，真实模型调用显式触发 | 关闭 `AGENT_CORE_BUILD_CONNECTORS`，继续使用原生端点或宿主自定义实现 |
| 6. 宿主接入与压力验证 | 参考宿主演示 worker 与主线程交接，CLI 增加可选 `/plan` 和 `/dispatch`，Eval 分开任务加载、执行、判分和报告 | 关闭后无悬空回调，队列过载可观察，旧 CLI 和评测参数仍有效 | 按宿主关闭 World 入口，先排空或显式取消已受理工作 |
| 7. 可配置组织与本机工作台 | 共用 Workflow 和 Session。Hub 管理团队配置、技能引用与角色记忆，CLI 可运行同一份配置 | 保留评审预设。测试多阶段交接、事件派单、Rowboat 结构转换、按角色授权与连接器关闭场景 | 停止 Hub 即可，原有命令和原生端点可继续运行 |

### 7.1 单轮回归与独立修复

运行时与宿主回归已覆盖连续摘要、不完整摘要回退、上下文预算、Validator 中断和参考宿主迟到回调。Session 与执行器共用观察者注册表，`Reconfigure` 遇到不同注册表会返回 `false` 并保留原配置。CLI 另有跨进程事实召回、无关提问隔离和工作区搜索剪枝测试。

| 已发现的问题 | 修改方式与验证点 |
|---|---|
| 连续压缩丢掉更早摘要，切换提示词又清空摘要 | 在 [Session](../source/runtime/src/agent_session.cpp#L110) 中分离提示词、旧摘要与待压缩轮次。假摘要器第二次收到旧摘要，切换提示词仍保留摘要。同步摘要继承取消信号和剩余时间 |
| 多步上下文预算从 80 字节涨到 87 字节 | 合并 [ContextPolicy](../source/runtime/src/context_policy.cpp#L30)、[Runner](../source/runtime/src/agent_runner.cpp#L203)、[Session](../source/runtime/src/agent_session.cpp#L324) 的消息计量。每轮取数一次，每步按最终消息重新分配可选注入预算，保留最新轮本身超限时的完整性约定 |
| Validator 执行期间取消，仍提交回答 | [校验返回后](../source/runtime/src/agent_runner.cpp#L379) 再检查中断，测试取消和过期都回滚历史，工具记录仍在 |
| 更换执行器后观察者分流 | [Reconfigure](../source/runtime/src/agent_session.cpp#L386) 复核注册表。调整 [原切换测试](../tests/architecture_test.cpp#L220) 使兼容切换共用原注册表，补不一致时拒绝且不改变旧配置的测试。该收紧需告知自定义宿主 |
| 参考宿主旧回调仍可交付 | [主线程实际回调前](../source/hosts/reference/src/reference_host.cpp#L384) 再检查弱引用与代次，锁外调用。A 已完成、B 已开始再取队列，只呈现当前结果 |
| CLI 的完整问句无法命中记忆，无关的 CLI 字样却能命中 | [写入](../source/hosts/cli/src/cli_commands.cpp#L334) 时区分来源和主题。明确支持的关键词或标签策略，用 [跨会话用例](../tests/host_runner_test.cpp#L324) 检查请求正文中的正反例 |
| 构建产物占满文本搜索名额 | 在 [搜索遍历](../source/plugins/tools/src/search_text_tool.cpp#L173) 中剪枝并检查取消，分开限制候选、有效文本和输出。复用文件工具的路径和有界读取逻辑，用大量构建产物加一个源文件复现 |

### 7.2 新的离线验收集

[调度器](../tests/agent_world_test.cpp)、[实体](../tests/entity_store_test.cpp)、[组织协作](../tests/review_team_test.cpp)和[商人规则](../tests/market_test.cpp)已有回归测试。[能力装配](../tests/assembly_test.cpp)和[团队启用](../tests/team_plan_test.cpp)覆盖解析、隔离和失败回滚。[多工单测试](../tests/multi_order_test.cpp)覆盖同批唤醒、队列饱和与撤回，[线程交接测试](../tests/world_host_test.cpp)覆盖异步执行、关闭和并发压力。下表保留完整验收目标，批内请求换订阅和多前置交付等用例仍在规划中。

| 输入序列 | 必须观察到的结果 |
|---|---|
| 先排 A1、A2，再排 B1，只有一个执行槽 | A1、B1、A2 依次开工，A 在就绪队列中最多出现一次。A1 未退出前 A2 不得开工 |
| 执行器拒收 → 异常 → 完成后才查询，另有两名等待者 | 暂时拒收不重复入队。执行异常只结算一次，三次读取一致。队列和并发计数最终归零 |
| A 成功、B 满、C 可用 → 重投事实 → B 恢复 | A、C 各处理一次，B 单独恢复。若旧 B 已撤销，替换后的 B 不收到旧消息 |
| 本批第一条规则替换第二条规则，同时撤销某工具授权 | 规则替换下批生效，本批执行前已能拒绝撤权的工具。递归 Pump 被拒绝 |
| 交付 → 缺验证方法 → 新增能力 → 重复上报 | 等待期间零模型调用，合格后同一尝试只发一次验证命令 |
| 新增 QA 能力时目标队列已满 → 释放一个位置 | 不留下空认领，重新匹配后只派一次，完成通知不被新请求挤掉 |
| 能力先到 → 同一版本交付 → 两名合格 QA 同时可用 | 只有一个独立验证者认领。提交者、越权岗位和其他项目均不能参与 |
| 空订阅时受理 → 新增订阅 → 重投同一事实 | 新订阅者没有收到旧事实。同一 ID 换内容则拒绝 |
| 先收到撤回 v7，再收到 v7 成功，两者在同一次 Pump 前到达 | 先应用撤回，旧命令有终态，复核次数为零 |
| 一次唤醒四单，第三单阻塞后再恢复 | 第四单仍能派出，各单在一次尝试中只认领一次 |
| 验证完成时事件入口已满 → 后续恢复 | 结果可查且释放执行槽，待发布事实只触发一次复核 |
| 验证中撤回 v7 → 提交 v8 → v7 迟到 | v7 结果有终态且不进入复核，v8 可以独立推进 |
| 两个前置交付只通过一个 → 第二个通过 → 重复验收 | 下游启动次数依次为 0、1、1。拒绝或仅模型回答成功均不解锁 |
| 同会话多命令、跨会话并发、排队过期、发送前取消 | 会话内有序，其他会话可继续。未开始的过期或取消命令不产生模型请求 |
| 队列满、异常、Busy、订阅回流、场景关闭 | 可解释地拒绝或终止。受理票据逐一结算，派生受限，无悬空访问和主线程等待 worker 的死锁 |
| 同一 Pump 前库存高 → 低 → 高 | 保留两次跨阈值变化，出队时复核当前库存，已恢复则无需推理或采购 |
| 重复取消 → 执行返回 → 重建实体 → 收到旧计时信号 | 旧命令唯一终态，实际退出前仍占槽，新任务拥有新的取消源，旧信号无效 |
| 两个响应规则各触发两个后续事实，根预算仅剩三条 | 所有分支合计最多派生三条，第四条有明确超限记录 |
| 缺依赖、重复单值、依赖环、可选缺失与可选版本冲突 | 仅可选缺失能正常生成计划。所有预览路径的工厂调用数为零 |
| 两个项目声明同名工具，父表有同类型的工作区服务 | 各会话读取自己的工作区，私有工具地址不同。共享依赖仅限计划中的授权项 |
| 注册产物与声明不符，或最后一个必需岗位准备失败 | 新订阅可见数为零，已获资源逆序释放，旧团队仍能接单 |

### 7.3 兼容与交付

单体模式保持原 API 和旧配置可用。上次评审记录的基线为 Windows Debug 下 12 个 CTest 目标、214 个 doctest 用例、14 条 mock 任务。首轮已把确定性 [CTest 门槛](../source/eval/CMakeLists.txt#L26) 从 0.7 提到 1.0，真实模型评测另设指标。每批改动重跑存量与新增用例，再分别构建仅 Runtime、Runtime 加装配、Runtime 加编排、三者齐用四种组合。优先新增类型和私有实现，避免改动已发布结构体布局、枚举或虚表。若确需破坏兼容，按 [ABI 规则](build-delivery.md#L86) 升级并重新发布。

上线前记录消息入队、去重、排队耗时、派单原因、模型调用次数、过期和取消结果，按 correlation_id、command_id、run_id 关联。有条件时比较两种负载下的内存、队列峰值和 P95 延迟，包括大量空闲 NPC 的少量变化，以及一个项目中密集交付造成的突发派单。用数据决定是否需要高性能 ECS 存储或外部消息中间件。

<a id="references"></a>
## 8. GitHub 上有哪些相近实现

三项重点研究见[源码对照与取舍](agent-world-sources.md)，内含固定提交、实现、测试与推演。其他项目保留为补充参考。调研日期为 2026-12-17，未在本地运行上游项目或做性能排名。

| 项目与材料 | 与 Mariana 相似的机制 | 建议借鉴和保留的差异 |
|---|---|---|
| [ecs-agent · Python](agent-world-sources.md#ecs-agent) | 步骤依赖、活跃实体查询、系统替换、独立订阅队列与子任务结果 | 采用分批生效和可查询结果。World 串行提交变更，每个订阅独立记录进度 |
| [Polaris · Rust](agent-world-sources.md#polaris) | 能力依赖与产物校验、作用域传递、图校验、取消收尾 | 解析和创建分开，按计划显式共享资源，保留本地历史回滚规则。暂缓通用图执行器 |
| [SObjectizer · C++](agent-world-sources.md#sobjectizer) | 订阅过滤、队列轮转、容量回退、成组注册、超时和注销 | 采用按活跃会话调度、成组启用与超时复查。沿用宿主执行器，已受理命令逐一结算 |
| [stevevista/libagent](https://github.com/stevevista/libagent) · C++20 · [HandoffRouter 源码](https://github.com/stevevista/libagent/blob/main/include/libagent/orchestration.hpp) | 可插拔记忆、ReAct 和工具调用，将专长 Agent 暴露为路由者可调用的工具 | 可用于短请求委派。长任务和跨岗位审批走异步票据，避免互相等待 |
| [systemal/Alice](https://github.com/systemal/Alice) · C++ 内核 · [插件指南](https://github.com/systemal/Alice/blob/main/docs/PLUGIN_GUIDE.md) | Mod 注册处理逻辑、订阅事件、取消订阅，定时器可产生事件 | 借鉴成对注册和撤销。先用静态注册，暂缓多语言动态装载 |
| [SanderMertens/Flecs](https://github.com/SanderMertens/flecs) · C/C++ · [模块](https://www.flecs.dev/flecs/Manual.html) · [观察者](https://www.flecs.dev/flecs/ObserversManual.html) | 模块组织组件与系统，观察者在事件满足组件查询时响应 | 借鉴按状态筛选，避免为了投递普通消息而增删组件。实体查询与每会话的 FIFO 分工明确 |
| [Microsoft AutoGen](https://github.com/microsoft/autogen) · [主题与订阅](https://github.com/microsoft/autogen/blob/main/docs/design/02%20-%20Topics.md) · [运行时](https://github.com/microsoft/autogen/blob/main/python/packages/autogen-core/src/autogen_core/_single_threaded_agent_runtime.py) | 区分定向发送和主题发布，可将主题映射到特定 Agent 实例 | 借鉴消息模型。仓库已归档，仅作设计参考。后续工作流可对照 [Microsoft Agent Framework](https://github.com/microsoft/agent-framework) 的并发、交接与检查点 |

需要短请求委派时先考虑工具方式。需要跨事件唤醒、长期等待或多方验收时启用 World。只有在部署组合重复出现后，才引入完整的能力目录和装配计划。
