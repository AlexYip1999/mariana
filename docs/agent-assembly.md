# 按能力装配 Agent

`agent_assembly` 是独立的 C++20 库。宿主可只链接 `agent_assembly`、`agent_runtime`、`agent_core`。启用 `AGENT_CORE_BUILD_ASSEMBLY` 后，公开接口位于 `<agent/assembly/capability_catalog.h>`。已有宿主可以继续直接构造 Agent。

## 先预览，再创建

以下函数接受宿主提供的 `ChatModel`。每次 `Create` 都会生成独立 Agent 和会话。外部模型可以复用，宿主负责它的并发和生命周期。

```cpp
#include <agent/assembly/capability_catalog.h>
#include <iostream>

std::unique_ptr<agent::runtime::Agent> MakeReviewer(std::shared_ptr<agent::core::ChatModel> model)
{
    using namespace agent::assembly;
    CapabilityCatalog catalog;
    catalog.AddHostModel({"model.host"});
    catalog.Freeze();

    AgentDefinition definition;
    definition.id = "reviewer";
    definition.providers.push_back({"model.host"});
    auto plan = catalog.Resolve(definition);
    std::cout << plan.Describe();
    return plan.Create(model);
}
```

1. **登记工厂**。宿主用 `AddModel`、`AddTool`、`AddValidator` 注册可信工厂，或用 `AddHostModel` 声明显式注入的模型。提供者有唯一 ID、契约版本和依赖列表。`Freeze` 后不能继续登记。
2. **检查依赖和授权**。`Resolve(definition, allowed_tools)` 按声明顺序先解析依赖，再解析使用者。缺少可选提供者可跳过，版本不匹配、循环依赖、模型数量不为一、多个校验器或同名工具会报错。工具名必须与 `profile.tool_names` 一致且获得宿主授权，默认不授权任何工具。
3. **预览计划**。`Describe` 输出成员 ID、提供者 ID、版本、种类和作用域。预览不执行工厂，不展开提示词或模型凭据。ID 会原样显示，请使用公开标识。
4. **创建会话**。普通工厂每次必须返回非空、没有其他共享持有者的实例。仅 `AddHostModel` 接受外部模型。创建时校验实际产物，失败时按创建逆序释放已持有的实例。工厂自身产生的外部副作用需要由工厂负责清理。

当前通用工厂仅覆盖模型、只读且无需审批的工具和校验器。依赖记忆召回、压缩或主线程审批的组合继续走宿主原有构造路径。配置只能选择已注册的能力，未提供运行时动态库加载。

## 仓库里的两个入口

在仓库根目录构建后，可以从两个程序预览同一套工作区能力。

```powershell
.\build\vs2022\bin\Debug\agent-cli.exe --plan workspace
.\build\vs2022\bin\Debug\agent-eval.exe --plan workspace
```

这两个入口单独使用。它们会检查工作区目录，输出宿主模型、`read_file`、`list_dir` 和 `search_text` 的绑定后退出。预览的是内置工作区定义，不读取交互会话或评测任务，也不启动模型。

同时启用编排库后，`agent-team-demo.exe --config .\resources\team.json --plan` 可预览整组成员。去掉 `--plan` 运行离线工单。宿主在 World 空闲且岗位名单一致时创建一整组新会话，再一次替换旧绑定。若成员创建失败，旧会话仍可运行。成功替换会新建会话历史，待处理的业务状态由宿主管理。
