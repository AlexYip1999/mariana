#include "agent/hosts/common/workspace_plan.h"

#include <ostream>
#include <stdexcept>
#include <utility>

#include "agent/hosts/common/tool_catalog.h"

namespace agent::hosts::common
{
namespace
{

constexpr const char* kHostModel = "model.host";

std::string ToolProviderId(const std::string& name)
{
    return "tool." + name;
}

} // namespace

void ToolCatalog::RegisterTools(assembly::CapabilityCatalog& catalog, const std::filesystem::path& workspace) const
{
    const auto root = std::filesystem::canonical(workspace);
    if (!std::filesystem::is_directory(root))
    {
        throw std::invalid_argument("workspace must be a directory");
    }
    for (const Entry& entry : m_entries)
    {
        assembly::Provider provider;
        provider.id = ToolProviderId(entry.name);
        catalog.AddTool(std::move(provider), entry.descriptor,
                        [factory = entry.factory, root]
                        {
                            if (!std::filesystem::is_directory(root) || std::filesystem::canonical(root) != root)
                            {
                                throw std::runtime_error("workspace is no longer available");
                            }
                            return factory(root);
                        });
    }
}

assembly::AssemblyPlan ResolveWorkspacePlan(const std::filesystem::path& workspace)
{
    const auto tools = WorkspaceToolCatalog();
    assembly::CapabilityCatalog catalog;
    catalog.AddHostModel({kHostModel, 1, {}});
    tools.RegisterTools(catalog, workspace);
    catalog.Freeze();

    assembly::AgentDefinition definition;
    definition.id = "workspace";
    // 留空使用宿主模型的默认名称，预览里的 host 只说明模型来源。
    definition.profile.tool_names = tools.Names();
    definition.providers.push_back({kHostModel});
    for (const auto& name : definition.profile.tool_names)
    {
        definition.providers.push_back({ToolProviderId(name)});
    }
    return catalog.Resolve(std::move(definition), tools.Names());
}

std::optional<int> TryPreviewWorkspace(const std::vector<std::string>& arguments, std::ostream& output,
                                       std::ostream& error)
{
    if (arguments.empty() || arguments.front() != "--plan")
    {
        return std::nullopt;
    }
    if (arguments.size() != 2 || arguments[1] != "workspace")
    {
        error << "usage: --plan workspace\n";
        return 2;
    }
    const auto description = ResolveWorkspacePlan().Describe();
    output << description;
    if (description.empty() || description.back() != '\n')
    {
        output << '\n';
    }
    return 0;
}

} // namespace agent::hosts::common
