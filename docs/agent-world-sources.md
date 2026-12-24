# 从源码看 Mariana 的装配、事件与调度

[返回架构方案](agent-world-design.md) · [ecs-agent](#ecs-agent) · [Polaris](#polaris) · [SObjectizer](#sobjectizer) · [综合决策](#choices)

2026-12-17，基于 Mariana `dev@f09e7ba`。以下沿调用链静态阅读三个项目的实现和相关测试。链接固定到各自提交。未运行上游代码，文中的推演和 Mariana 规则均为设计判断，不能据此推断吞吐、可靠性或生产成熟度。

| 样本 | 研究问题 | 对 Mariana 最重要的结论 |
|---|---|---|
| [MoveCloudROY/ecs-agent · f380dea](https://github.com/MoveCloudROY/ecs-agent/tree/f380dea2c0c0846c649ad5dc1914f17cdbc780b6) | 已知某个岗位，何时能让它执行？ | 按组件找到候选，另查执行资格。变更规则有明确的生效边界 |
| [RadiantAILabs/polaris · de6976e](https://github.com/RadiantAILabs/polaris/tree/de6976e8d9b179e8895198b23a661f742317c948) | 配置说有某项能力，什么时候可以信它？ | 先解析依赖，再检查实际产物和资源共享方式，最后确认入口可用 |
| [Stiffstream/sobjectizer · 8aff5d2](https://github.com/Stiffstream/sobjectizer/tree/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5) | 同一事实通知多人时，谁排队、谁占线程？ | 接收地址、串行队列和工作线程分开建模，独立控制容量与并发 |

<a id="ecs-agent"></a>
## 1. ecs-agent 如何决定谁在什么时候行动

### 1.1 把编排顺序变成可检查的数据

[`resolve_steps`](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/authoring/scheduling.py#L10-L56) 把 `before/after` 约束转成依赖，按名称稳定选择就绪步骤，拒绝缺项、环和与依赖矛盾的优先级。此时没有调用系统工厂。[`install_steps`](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/authoring/scheduling.py#L59-L89) 再创建候选系统，核对 `process` 和恢复清单里的类型，准备完才注册。[恢复测试](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/tests/test_agent_authoring_remaining.py#L604-L624) 先缺失自定义步骤，断言没有残留实例，再补齐配置并验证步骤只执行一次。

Mariana 可以让宿主在不创建模型和工具时预览装配计划。清单记录稳定的提供者 ID、契约版本和配置摘要，便于比较 CLI 与 Eval 的差异。C++ 类名、RTTI 和函数地址都不适合作为跨构建身份。第一版只为装配依赖排序，业务规则暂用稳定的注册顺序。

### 1.2 查询、资格、调度是三次不同的判断

[`Query.get`](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/core/query.py#L18-L47) 从首个组件集合出发，检查其余类型是否齐全。[`World.query_active`](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/core/world.py#L195-L222) 在普通查询之上过滤活跃实体，同一处的 `process` 还会拒绝并发驱动。[系统执行器](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/core/system.py#L63-L132) 在执行边界应用变更，按优先级和注册序分组，同优先级通过 `TaskGroup` 并发执行。[替换测试](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/tests/test_system.py#L379-L421) 验证本轮见旧实现、下轮见新实现。启动顺序无法保证并发写入的先后。

Mariana 的查询从“等待某种验证方法”的工单索引开始。角色匹配后再判断独立性、授权和代次，最后检查队列容量。固定本批规则与订阅，业务状态由 World 按序提交，避免两个规则同时读到同一个空闲席位并重复认领。每次提交复核状态版本。

### 1.3 观察、排队与等待结果各有不同的失败方式

- [`EventBus.publish`](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/core/event_bus.py#L47-L100) 按精确事件类型复制处理器列表，再并发等待处理器，收集异常。隔离异常也可能等到慢处理器结束。
- [`MessageBusSystem.subscribe/publish`](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/systems/message_bus.py#L94-L193) 为每个主题和订阅者建有界队列，按订阅者 ID 排序，逐一等待入队，超时抛出。[消息测试](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/tests/test_message_bus.py#L43-L130) 覆盖单订阅 FIFO、满队列、请求超时、迟到和重复回复。
- [子任务管理器](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/systems/subagent_runtime.py#L173-L220) 把会话记录与唤醒信号分开。[更新终态](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/systems/subagent_runtime.py#L331-L345) 先改状态再设置信号，[异常路径](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/src/ecs_agent/systems/subagent_runtime.py#L241-L265) 在正常收尾失败时也写失败状态并唤醒。[结果等待测试](https://github.com/MoveCloudROY/ecs-agent/blob/f380dea2c0c0846c649ad5dc1914f17cdbc780b6/tests/test_subagent_result_future.py#L87-L166) 涵盖先完成后等待、取消和两名等待者。

从投递循环可以推演出一个反例。假设 A 已入队，B 超时抛错，则 C 可能尚未尝试。把同一消息从头广播一遍可能重复投给 A。单队列的测试无法证明多订阅投递具有原子性。Mariana 按订阅保留处理进度，允许 C 继续，B 独立补投。每条命令有可查询的结果记录，通知仅作唤醒。唯一终态由 Mariana 自己保证。见[投递和结算规则](agent-world-design.md#delivery)。

<a id="polaris"></a>
## 2. Polaris 如何证明插件已就绪

### 2.1 能力声明和实际提供的资源要对账

[`Server::finish`](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L808-L859) 补默认依赖，合并插件 ID 和能力依赖两类边，排序后调用 `build`，检查产物并生成清单，再运行 `ready`、建立调度表和绑定延迟全局资源。

| 检查点 | 源码行为 | 对 Mariana 的取舍 |
|---|---|---|
| [解析依赖](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L1033-L1093) | `requires`、`extends` 要求提供者先存在，可选能力缺失允许，选中但版本不兼容会报错 | 只解析当前定义选择的依赖。单值槽绑定一个提供者，工具和观察者按稳定 ID 组合 |
| [核实产物](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L1095-L1136) | 按类型在资源、全局对象或 API 中检查是否存在 | 进一步记录创建来源和作用域。另一插件或父表里碰巧有同类型对象，不能替声明者通过检查 |
| [结束和清理](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L864-L946) | `run` 调用 `finish`，宿主另行[驱动更新](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L749-L771)，显式清理逆序处理 | `build` 后的校验仍可能失败。不能仅凭有清理函数就推断启动失败会自动回退，需给本次准备的资源单独保存撤销动作 |

[单元测试](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L1543-L1675) 覆盖注册顺序反转、可选项缺失、缺提供者、重复、版本不匹配，以及声明了能力却没有插入资源。另看 [HTTP 插件](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_app/src/plugin.rs#L304-L377)，普通 HTTP 绑定在派生任务中执行，失败记录日志。**对外接单需要入口确认**。Mariana 应先在私有环境准备所有必需成员和通道，再一次切换路由，不能只看工厂返回成功。

### 2.2 作用域决定谁能接触哪份实例

[`ContextFactory`](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_system/src/server.rs#L1449-L1461) 共享全局对象并按工厂创建局部资源。[`ContextPolicy`](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_graph/src/node.rs#L1239-L1359) 的新子上下文仍可见全局，对局部资源可选择沿父链读取、复制、按领域规则派生或工厂新建。[派生测试](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_graph/tests/context_policy_verbs.rs#L406-L467) 同时展示独立状态和共享原子值。是否隔离取决于具体资源的行为。

[Mariana 的 `ServiceRegistry::CreateOrGet`](../source/runtime/include/agent/runtime/service_registry.h#L38) 先调用会回查父级的 `Get`。父表已注册同一接口类型的服务时，两个子表都会复用该实例，绕过各自的工厂。工具则另由 `ToolRegistry` 按名称管理。共享资源逐项注入，私有资源直接调用工厂并核对来源。保留本地 `ContextPolicy` 管理提示上下文的含义，资源传播规则放进装配计划。

### 2.3 图能校验连接，实际结果仍要复核

[图结构校验](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_graph/src/graph/validation.rs#L65-L137) 检查入口、可达性、边和路由等约束。[执行器校验](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_graph/src/executor/mod.rs#L436-L517) 进一步分析资源和输出。动态分支存在一条可能产生结果的路径，无法保证本次选择的分支会产生该结果。Mariana 先校验命令类型是否有唯一处理器和匹配的输入契约，执行后按工单版本和实际证据验收。缺 QA 是可以等待的业务状态，缺少必需的命令处理器是部署错误。

[并行分支](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_graph/src/executor/run.rs#L495-L545) 常规错误允许提前失败，取消信号已触发时先暂存错误，等待在途分支收尾。结构错误优先，其余错误可被中断覆盖。[`TurnGuard`](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_sessions/src/api.rs#L157-L201) 集中清除中断槽、收尾并记录空闲。[中断路径](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_sessions/src/api.rs#L1746-L1816) 会推进轮次并尝试检查点，失败路径不同。可对照[重复取消和下一轮](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_sessions/tests/turn_cancellation.rs#L429-L551)及[失败重试](https://github.com/RadiantAILabs/polaris/blob/de6976e8d9b179e8895198b23a661f742317c948/crates/polaris_sessions/tests/failed_turn.rs#L112-L164)测试。

Mariana 只借鉴每次执行独立取消、集中收尾和下一轮隔离。Mariana 继续按 [`ShouldRollback`](../source/runtime/src/turn_transaction.cpp#L13) 回滚返回 `RunStatus::Cancelled` 或 `RunErrorCode::DeadlineExceeded` 的回合。结束一次外部等待不会触发这种回滚。若模型回合已提交历史，后来业务结果失效，调度器不能假定已撤回历史或外部操作。

<a id="sobjectizer"></a>
## 3. SObjectizer 怎样把一条消息送到执行线程

### 3.1 投递地址和执行队列有两套职责

在普通事件投递路径上，[本地 mbox](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/impl/local_mbox.hpp#L844-L897) 先按消息类型寻找订阅者，再按过滤条件决定是否转给消息接收端。[单消费者 mbox](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/impl/mpsc_mbox.hpp#L182-L197) 要求订阅方属于同一所有者。[`agent_t::push_event`](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/agent.cpp#L1619-L1638) 才构造 `execution_demand_t` 并推入实际调度队列。一个订阅地址并不隐含一条专用队列或一条专用线程。

Mariana 用订阅表查找处理事实的规则。规则可提出数据变更，也可选出具体目标，用会话键定位一条串行队列。三个规则关注同一事实并不意味着要创建三个模型会话。首版不引入通用 Actor 基类、消息转发网或每实体线程。

### 3.2 按活跃队列轮转，分别计算排队与执行容量

[线程池队列入队](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/disp/thread_pool/impl/basic_event_queue.hpp#L86-L105) 在锁内记住是否由空变非空，解锁后才登记就绪。[批量限制](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/disp/thread_pool/impl/basic_event_queue.hpp#L304-L314) 和[工作线程](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/disp/thread_pool/impl/work_thread_template.hpp#L322-L368) 配合，达到本批上限后尝试切换到其他队列。没有竞争者时可继续本队列。这是具体线程池的行为，不能推广成所有调度器的公平保证。

[带容量限制的接收端](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/impl/message_sink_with_message_limit.hpp#L90-L134) 先占位，超限回退，入队异常也有回退保护。[普通消息处理入口](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/agent.cpp#L1800-L1814) 在查找和调用处理器前就归还等待额度。[突发丢弃测试](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/test/so_5/message_limits/drop_at_peaks/main.cpp#L52-L101) 每批发送三次，配置上限二并验证两次回复。

在 Mariana 中，对可能耗时数十秒的 `Send`，每次只从同一会话取一项，返回后才能再就绪。等待名额、实际工作线程和已承诺的结果记录分别限额。对已受理的业务命令必须给出终态，丢弃策略只适合明确允许损失的观察数据。

### 3.3 组装、超时和注销中的失效窗口

| 路径 | 源码和反例 | Mariana 的规则 |
|---|---|---|
| 成组上线 | [准备及绑定](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/coop.cpp#L218-L269) 在定义所有成员前预留调度资源，[失败分支](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/coop.cpp#L293-L326) 撤销已成功的预留。[测试](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/test/so_5/coop/throw_on_bind_to_disp_2/main.cpp#L103-L148) 让第六个成员失败并检查无残留成员 | 按一份部署中标为必需的成员成组启用。发布之前完成所有可能失败的准备。旧部署保留到切换成功 |
| 定时器 | [状态超时处理](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/agent.cpp#L2362-L2389) 收到信号后复查当前状态路径和单调时钟。有可能根本没有状态过期。[重设测试](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/test/so_5/state/time_limit/reset_limit/main.cpp#L25-L46) 先取消再设置新期限 | 旧信号要同时匹配实体代次、命令、尝试和当前截止点。复用同一岗位不能使旧超时对新任务生效 |
| 停收 | [注销过程](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/so_5/agent.cpp#L1381-L1434) 在锁内排入收尾动作、解除队列绑定，可配置跳过待处理项。[测试](https://github.com/Stiffstream/sobjectizer/blob/8aff5d254d6a29bde2dcf526bfb8aacb7aacb1c5/dev/test/so_5/event_handler/skip_demands_on_dereg/main.cpp#L19-L46) 第一条触发注销，后两条处理器若执行就报错 | 停止新准入，明确排空或取消。即便跳过处理也要结算已受理命令。宿主继续提供工具、回调与结果通道，直至实际退出 |

<a id="choices"></a>
## 4. 组合起来，哪些约束必须留下

同一张工单可以经历“交付 → 验证 → 返工 → 再次交付”。三类关系各有不同的正确性条件。

| 关系 | 核心检查 | 错误地合并后会怎样 |
|---|---|---|
| 部署依赖 | 提供者先于使用者，依赖无环，绑定可解释 | 把返工也放入依赖排序，会拒绝合法业务循环 |
| 事件与规则 | 可以反馈，只有有效状态变化才能派生工作。同一根请求共享总预算 | 每个订阅者复制一份剩余预算，宽度不断扩张仍可能耗尽资源 |
| 会话与执行 | 按目标串行、跨目标限并发，结果可查询，收尾后再释放 | 把事件广播成功当成验收成功，会让下游在 QA 返回前启动 |

建议先用两条会话队列、一条等待索引和一个手动执行器，驱动 [QA 案例](agent-world-design.md#examples)。在第一个验证仍运行时撤回交付、更新能力、模拟旧定时器和迟到结果。检查同一尝试没有重复认领，旧版本没有被验收，关闭后没有任务仍在执行。再按[重构计划](agent-world-design.md#roadmap)提取通用能力。无需将三个项目中的任何一个作为基础依赖。
