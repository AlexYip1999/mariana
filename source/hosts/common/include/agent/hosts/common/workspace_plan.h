#pragma once

#include <filesystem>
#include <iosfwd>
#include <optional>
#include <string>
#include <vector>

#include "agent/assembly/capability_catalog.h"

namespace agent::hosts::common
{

/// CLI 和 Eval 的内置工作区定义。预览只解析声明，创建时由宿主注入模型。
assembly::AssemblyPlan ResolveWorkspacePlan(const std::filesystem::path& workspace = ".");

/// 仅处理独立的 --plan workspace。普通启动参数交回宿主原有解析器。
std::optional<int> TryPreviewWorkspace(const std::vector<std::string>& arguments, std::ostream& output,
                                       std::ostream& error);

} // namespace agent::hosts::common
