#include "agent/assembly/capability_catalog.h"

#include <algorithm>
#include <set>
#include <sstream>
#include <stdexcept>
#include <utility>
#include <variant>

#include "agent/runtime/agent_runner.h"
#include "agent/runtime/composition.h"

namespace agent::assembly
{
namespace
{

struct HostModel
{};

void ValidateTool(const runtime::ToolDescriptor& tool)
{
    if (!core::IsValidToolName(tool.name) || tool.side_effects || tool.access_scope != runtime::ToolAccessScope::Read ||
        tool.approval != runtime::ToolApprovalMode::NotRequired ||
        (!tool.thread_affinity.empty() && tool.thread_affinity != "inline" && tool.thread_affinity != "worker"))
    {
        throw std::invalid_argument("unsupported tool or policy: " + tool.name);
    }
}

} // namespace

struct CapabilityCatalog::Entry
{
    Provider provider;
    std::variant<HostModel, ModelFactory, ToolFactory, ValidatorFactory> factory;
    runtime::ToolDescriptor tool;
};

struct AssemblyPlan::Data
{
    AgentDefinition definition;
    std::vector<std::shared_ptr<const CapabilityCatalog::Entry>> entries;
};

void CapabilityCatalog::Add(Entry entry)
{
    if (m_frozen)
    {
        throw std::logic_error("capability catalog is frozen");
    }
    const std::string id = entry.provider.id;
    if (id.empty() || entry.provider.version == 0)
    {
        throw std::invalid_argument("invalid provider id or version: " + id);
    }
    for (const auto& dep : entry.provider.dependencies)
    {
        if (dep.id.empty() || dep.version == 0)
        {
            throw std::invalid_argument("invalid dependency in " + id);
        }
    }
    if (!m_entries.emplace(id, std::make_shared<const Entry>(std::move(entry))).second)
    {
        throw std::invalid_argument("duplicate provider: " + id);
    }
}

void CapabilityCatalog::AddModel(Provider provider, ModelFactory factory)
{
    if (!factory)
    {
        throw std::invalid_argument("missing model factory: " + provider.id);
    }
    Add({std::move(provider), std::move(factory), {}});
}

void CapabilityCatalog::AddHostModel(Provider provider)
{
    Add({std::move(provider), HostModel{}, {}});
}

void CapabilityCatalog::AddTool(Provider provider, runtime::ToolDescriptor descriptor, ToolFactory factory)
{
    if (!factory || descriptor.name.empty())
    {
        throw std::invalid_argument("missing tool name or factory: " + provider.id);
    }
    Add({std::move(provider), std::move(factory), std::move(descriptor)});
}

void CapabilityCatalog::AddValidator(Provider provider, ValidatorFactory factory)
{
    if (!factory)
    {
        throw std::invalid_argument("missing validator factory: " + provider.id);
    }
    Add({std::move(provider), std::move(factory), {}});
}

void CapabilityCatalog::Freeze()
{
    m_frozen = true;
}

AssemblyPlan CapabilityCatalog::Resolve(AgentDefinition definition, const std::vector<std::string>& allowed_tools) const
{
    if (!m_frozen)
    {
        throw std::logic_error("freeze capability catalog before resolving");
    }
    const auto& profile = definition.profile;
    if (definition.id.empty() || profile.max_steps <= 0 || profile.turn_timeout_ms <= 0)
    {
        throw std::invalid_argument("invalid agent id, model or turn limits");
    }
    if (profile.memory_policy.enable_recall || profile.memory_policy.enable_compaction)
    {
        throw std::invalid_argument("memory requires a host-specific factory");
    }
    auto data = std::make_shared<AssemblyPlan::Data>();
    std::set<std::string> resolved;
    std::vector<std::string> path;
    std::string model;
    std::string validator;
    std::set<std::string> tools;
    const auto visit = [&](const auto& self, const Requirement& requirement) -> void
    {
        const auto& id = requirement.id;
        const auto found = m_entries.find(id);
        const auto fail = [&](const std::string& why)
        {
            std::string message = definition.id;
            for (const auto& parent : path)
            {
                message += " -> " + parent;
            }
            throw std::invalid_argument(message + " -> " + id + ": " + why);
        };
        if (id.empty() || requirement.version == 0)
        {
            fail("invalid requirement");
        }
        if (found == m_entries.end())
        {
            if (requirement.optional)
            {
                return;
            }
            fail("missing provider");
        }
        const auto& entry = *found->second;
        if (entry.provider.version != requirement.version)
        {
            fail("expected version " + std::to_string(requirement.version) + ", got " +
                 std::to_string(entry.provider.version));
        }
        if (resolved.contains(id))
        {
            return;
        }
        if (std::find(path.begin(), path.end(), id) != path.end())
        {
            fail("dependency cycle");
        }
        path.push_back(id);
        for (const auto& dep : entry.provider.dependencies)
        {
            self(self, dep);
        }
        path.pop_back();

        if (std::holds_alternative<ToolFactory>(entry.factory))
        {
            ValidateTool(entry.tool);
            const auto& name = entry.tool.name;
            if (std::find(allowed_tools.begin(), allowed_tools.end(), name) == allowed_tools.end())
            {
                fail("tool not granted: " + name);
            }
            if (!tools.insert(name).second)
            {
                fail("duplicate tool: " + name);
            }
        }
        else
        {
            auto& slot = std::holds_alternative<ValidatorFactory>(entry.factory) ? validator : model;
            if (!slot.empty())
            {
                fail("conflicting provider: " + slot);
            }
            slot = id;
        }
        data->entries.push_back(found->second);
        resolved.insert(id);
    };
    // 同一配置始终按声明顺序深度优先解析，依赖先于使用者，未选插件不参与。
    for (const auto& provider : definition.providers)
    {
        visit(visit, provider);
    }
    if (model.empty())
    {
        throw std::invalid_argument("no model provider for " + definition.id);
    }
    if (profile.model.empty() && !std::holds_alternative<HostModel>(m_entries.at(model)->factory))
    {
        throw std::invalid_argument("missing model name for " + definition.id);
    }
    for (const auto& name : profile.tool_names)
    {
        if (!tools.erase(name))
        {
            throw std::invalid_argument("missing or duplicate profile tool: " + name);
        }
    }
    if (!tools.empty())
    {
        throw std::invalid_argument("tool not requested by profile: " + *tools.begin());
    }
    data->definition = std::move(definition);
    return AssemblyPlan(std::move(data));
}

AssemblyPlan::AssemblyPlan(std::shared_ptr<const Data> data)
    : m_data(std::move(data))
{}

const AgentDefinition& AssemblyPlan::Definition() const
{
    return m_data->definition;
}

std::string AssemblyPlan::Describe() const
{
    std::ostringstream out;
    out << "agent " << Definition().id << "\n";
    for (const auto& entry : m_data->entries)
    {
        out << "  " << entry->provider.id << "@" << entry->provider.version;
        if (std::holds_alternative<HostModel>(entry->factory))
        {
            out << "  model  host";
        }
        else if (std::holds_alternative<CapabilityCatalog::ModelFactory>(entry->factory))
        {
            out << "  model  session";
        }
        else if (std::holds_alternative<CapabilityCatalog::ToolFactory>(entry->factory))
        {
            out << "  tool " << entry->tool.name << "  session";
        }
        else
        {
            out << "  validator  session";
        }
        out << "\n";
    }
    return out.str();
}

// Runner 和 ToolRegistry 持有产物的其它引用。将此处的最后一份引用按创建逆序释放，
// 使工厂异常、组合校验失败和正常销毁走同样的清理路径。
namespace
{
struct SessionResources
{
    std::vector<std::shared_ptr<void>> products;

    ~SessionResources()
    {
        while (!products.empty())
        {
            products.pop_back();
        }
    }

    template <typename T> std::shared_ptr<T> Own(std::shared_ptr<T> product, const std::string& provider)
    {
        if (!product)
        {
            throw std::runtime_error("no product from " + provider);
        }
        if (product.use_count() != 1)
        {
            throw std::runtime_error("expected a private session instance from " + provider);
        }
        products.push_back(product);
        return product;
    }
};
} // namespace

std::unique_ptr<runtime::Agent> AssemblyPlan::Create(std::shared_ptr<core::ChatModel> host_model) const
{
    const auto& definition = Definition();
    const bool external = std::any_of(m_data->entries.begin(), m_data->entries.end(),
                                      [](const auto& entry)
                                      {
                                          return std::holds_alternative<HostModel>(entry->factory);
                                      });
    if (external != static_cast<bool>(host_model))
    {
        throw std::invalid_argument("host model does not match plan for " + definition.id);
    }

    auto resources = std::make_shared<SessionResources>();
    auto tools = std::make_shared<runtime::ToolRegistry>();
    runtime::RunnerDependencies runner;
    runner.model = std::move(host_model);
    runner.tools = tools;
    runner.tool_policy = std::make_shared<runtime::AllowListToolPolicy>(definition.profile.tool_names);
    runner.context_policy = std::make_shared<runtime::KeepRecentTurnsPolicy>();
    runner.tool_output_policy = std::make_shared<runtime::TruncateToolOutputPolicy>();
    runner.tool_scheduler = std::make_shared<runtime::InlineToolScheduler>();
    runner.systems = std::make_shared<core::SystemRegistry>();

    runtime::AgentDescriptor descriptor;
    descriptor.id.value = definition.id;
    descriptor.name = definition.id;
    for (const auto& entry : m_data->entries)
    {
        const auto& id = entry->provider.id;
        descriptor.capabilities.push_back(id);
        if (std::holds_alternative<HostModel>(entry->factory))
        {
            resources->products.push_back(runner.model);
        }
        else if (auto model = std::get_if<CapabilityCatalog::ModelFactory>(&entry->factory))
        {
            runner.model = resources->Own((*model)(definition), id);
        }
        else if (auto validator = std::get_if<CapabilityCatalog::ValidatorFactory>(&entry->factory))
        {
            runner.validator = resources->Own((*validator)(), id);
        }
        else if (auto tool = std::get_if<CapabilityCatalog::ToolFactory>(&entry->factory))
        {
            std::string error;
            if (!tools->Register(resources->Own((*tool)(), id), entry->tool, error))
            {
                throw std::runtime_error(id + ": " + error);
            }
        }
    }
    const auto validation = runtime::ValidateComposition(runner, definition.profile);
    if (!validation.Ok())
    {
        throw std::runtime_error(definition.id + ": " + validation.Describe());
    }
    runtime::AgentDependencies dependencies;
    dependencies.services = std::make_shared<runtime::AgentScope>();
    dependencies.services->Set(resources);
    dependencies.executor = std::make_shared<runtime::AgentRunner>(std::move(runner));
    return std::make_unique<runtime::Agent>(std::move(descriptor), definition.profile, std::move(dependencies));
}

} // namespace agent::assembly
