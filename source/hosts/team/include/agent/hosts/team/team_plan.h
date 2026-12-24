#pragma once

#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "agent/assembly/capability_catalog.h"
#include "agent/hosts/team/review_team.h"

namespace agent::hosts::team
{

TeamRoster LoadRoster(const std::filesystem::path& file);

// 一份已解析的岗位清单。所有定义通过后，才允许为这份清单创建会话。
class TeamPlan
{
  public:
    using ModelFactory =
        std::function<std::shared_ptr<core::ChatModel>(const std::string& role, const std::string& id)>;

    TeamPlan(TeamRoster roster, ModelFactory factory);
    std::string Describe() const;
    bool Activate(ReviewTeam& team) const;

  private:
    TeamRoster m_roster;
    std::vector<assembly::AssemblyPlan> m_plans;
};

} // namespace agent::hosts::team
