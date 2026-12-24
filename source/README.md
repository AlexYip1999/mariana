# source

`source/` 是源码根目录，按模块组织。每个模块自包含，模块内目录约定：

```
<module>/
├── include/          # 对外头文件（可被其他模块 #include）
├── src/              # 实现（不对外暴露）
└── CMakeLists.txt    # 本模块的 target 定义
```

当前模块：

- `assembly/` 提供可选的 [agent_assembly](../docs/agent-assembly.md)，登记静态工厂、校验依赖与权限并按计划创建会话。
- `orchestration/` 提供可选的 `agent_orchestration` 库。由宿主驱动，依赖 `agent_runtime`，不包含领域类型。
- `organization/` 提供可选的 `agent_organization` 库，封装可配置多步骤工作流 `Workflow` 的任务分配、能力门槛与交付验收规则。
- `integrations/connectors/` 在 Windows 上提供 [ACP 连接器](../docs/agent-endpoints.md)，`hosts/acp/` 提供对应的命令行宿主。
- `hosts/organization/` 提供组织宿主库 `agent_organization_host`（顺序会话 `Session`、DAG 批次 `Batch`、分层子团队与自主派工）及供 Hub 调用的 `agent-hub-host`。
- `hosts/reference/` 中的 [WorldHost](hosts/reference/include/agent/hosts/reference/world_host.h) 提供独立的调度线程和有界执行队列，团队 CLI 与聊天终端共用这套调度。
- `hosts/team/` 是[离线多 Agent 协作示例](../docs/agent-world.md)，包含交付、验证与复核规则。
- `hosts/market/` 演示商人如何通过组件和事件响应库存变化。
- `hosts/common/` 为 CLI 和 Eval 提供共用的内置工具目录和工作区计划预览。

- `core/`：引擎无关的 agent 核心（`agent_core` 库，公共头文件 + 实现）
- `integrations/`：外部集成（`transport`、`model`；include 根与 namespace 仍为 `agent/transport`、`agent/model`）
- `plugins/`：能力插件（`metrics`、`tools`、`traces`）
- `runtime/`：`AgentSession` 负责配置、并发、记录上限、历史事务和 Turn 事件；`AgentRunner` 通过 `RunnerDependencies` 显式装配；`ExecuteTurn` 统一事务/事件协议，`TurnTransaction` 处理历史提交/回滚，`ToolDispatcher` 执行策略/预算/去重，`ToolScheduler` 留给宿主线程接入；`ToolDescriptor` + `ValidateComposition` 做工具治理与组合校验；`SystemNotifier` 负责观察者分发与异常隔离；`ServiceRegistry` 仅用于宿主服务装配。
- `hosts/cli/`：宿主 #1，命令行（`agent-cli`、`HostServices` / `AgentFactory` / `RunCliLoop` / `CommandRegistry`）

后续会加入 `hosts/unreal/`、`hosts/android/`、`hosts/ios/` 等宿主模块。

## 规则

1. 依赖方向：`hosts` → `runtime` / `plugins` / `integrations` → `core`；core 不得反向 include 宿主或外部集成。
2. 跨模块只通过目标（target）的 **PUBLIC include 目录** 与公开头文件依赖；不要 `#include "../../xxx/src/..."`。
3. 新增/改名模块时，同步更新根 `CMakeLists.txt` 的 `add_subdirectory`。
4. 每个模块只导出自有 `include/` 目录；`src/` 里的头文件视为私有实现。
