#pragma once

#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "agent/core/chat_model.h"
#include "agent/core/tool.h"
#include "agent/runtime/agent.h"
#include "agent/runtime/tool_descriptor.h"
#include "agent/runtime/validator.h"

namespace agent::assembly
{

struct Requirement
{
    std::string id;
    unsigned version = 1;
    bool optional = false;
};

struct Provider
{
    std::string id;
    unsigned version = 1;
    std::vector<Requirement> dependencies;
};

// 配置仅引用宿主登记的工厂，工具白名单还需通过宿主授权检查。
struct AgentDefinition
{
    std::string id;
    runtime::AgentProfile profile;
    std::vector<Requirement> providers;
};

class AssemblyPlan
{
  public:
    const AgentDefinition& Definition() const;
    std::string Describe() const;
    // 仅声明为外部绑定的模型可由调用方显式注入。其余工厂每次创建一份。
    std::unique_ptr<runtime::Agent> Create(std::shared_ptr<core::ChatModel> host_model = nullptr) const;

  private:
    friend class CapabilityCatalog;
    struct Data;
    explicit AssemblyPlan(std::shared_ptr<const Data> data);
    std::shared_ptr<const Data> m_data;
};

class CapabilityCatalog
{
  public:
    using ModelFactory = std::function<std::shared_ptr<core::ChatModel>(const AgentDefinition&)>;
    using ToolFactory = std::function<std::shared_ptr<core::Tool>()>;
    using ValidatorFactory = std::function<std::shared_ptr<runtime::Validator>()>;

    void AddModel(Provider provider, ModelFactory factory);
    void AddHostModel(Provider provider);
    void AddTool(Provider provider, runtime::ToolDescriptor descriptor, ToolFactory factory);
    void AddValidator(Provider provider, ValidatorFactory factory);
    void Freeze();

    // 解析不运行工厂。缺依赖、版本冲突、越权等返回带提供者 ID 的异常。
    AssemblyPlan Resolve(AgentDefinition definition, const std::vector<std::string>& allowed_tools = {}) const;

  private:
    friend class AssemblyPlan;
    struct Entry;
    void Add(Entry entry);
    std::map<std::string, std::shared_ptr<const Entry>> m_entries;
    bool m_frozen = false;
};

} // namespace agent::assembly
