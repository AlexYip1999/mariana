#pragma once

#include "agent/hosts/common/tool_catalog.h"

namespace agent::hosts::cli
{

using common::ToolCatalog;

inline ToolCatalog DefaultToolCatalog(const std::filesystem::path& memory_path = std::filesystem::path())
{
    return common::WorkspaceToolCatalog({"traces", memory_path});
}

} // namespace agent::hosts::cli
