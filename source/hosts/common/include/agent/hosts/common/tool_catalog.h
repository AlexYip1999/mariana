#pragma once

#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "agent/core/tool.h"
#include "agent/runtime/tool_descriptor.h"
#include "agent/runtime/tool_registry.h"

#if defined(AGENT_HAS_ASSEMBLY)
namespace agent::assembly
{
class CapabilityCatalog;
}
#endif

namespace agent::hosts::common
{

/// 工厂和描述符可跨工作区复用。每次 CreateRegistry 都单独构造工具实例。
class ToolCatalog
{
  public:
    using Factory = std::function<std::shared_ptr<core::Tool>(const std::filesystem::path&)>;

    bool Add(std::string name, Factory factory, runtime::ToolDescriptor descriptor = {});
    bool Has(const std::string& name) const;

    std::vector<std::string> Names() const;

    std::shared_ptr<runtime::ToolRegistry> CreateRegistry(const std::filesystem::path& workspace,
                                                          std::string& error) const;

#if defined(AGENT_HAS_ASSEMBLY)
    /// 将工厂绑定到指定工作区。只有创建会话时才会实例化工具。
    void RegisterTools(assembly::CapabilityCatalog& catalog, const std::filesystem::path& workspace) const;
#endif

  private:
    struct Entry
    {
        std::string name;
        Factory factory;
        runtime::ToolDescriptor descriptor;
    };

    std::vector<Entry> m_entries;
};

/// CLI 和 Eval 共用的只读工作区工具，宿主各自选择启用的名称。
ToolCatalog WorkspaceToolCatalog(std::vector<std::filesystem::path> search_exclusions = {});

} // namespace agent::hosts::common
