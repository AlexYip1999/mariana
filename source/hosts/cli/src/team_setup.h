#pragma once

#include <chrono>
#include <filesystem>
#include <functional>
#include <string>

#include "agent/hosts/team/review_team.h"

namespace agent::hosts::cli
{

// 预览和实际启用从同一份配置快照生成。只有 activate 能创建会话。
struct TeamSetup
{
    team::TeamRoster roster;
    std::string description;
    std::chrono::milliseconds timeout = std::chrono::seconds(30);
    std::function<bool(team::ReviewTeam&)> activate;
};

TeamSetup PrepareTeam(const std::string& mode, const std::filesystem::path& file);

} // namespace agent::hosts::cli
