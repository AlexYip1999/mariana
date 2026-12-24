#pragma once

#include <chrono>
#include <cstddef>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "agent/core/chat_model.h"
#include "agent/organization/workflow.h"

namespace agent::hosts::team
{

struct TeamRoster
{
    std::vector<std::string> verifiers{"qa"};
    std::string reviewer = "lead";
    std::string builder = "builder";
    bool operator==(const TeamRoster&) const = default;
};

using ::agent::organization::DeliverySubmitted;
using ::agent::organization::DeliveryWithdrawn;
using ::agent::organization::MethodAvailable;
using ::agent::organization::MethodUnavailable;
using ::agent::organization::OrderSubmitted;
using ::agent::organization::OrderWithdrawn;

enum class Stage
{
    Empty,
    Waiting,
    Verifying,
    Reviewing,
    Building,
    Done,
    Rejected,
    Withdrawn,
    Failed
};

struct OrderSnapshot
{
    DeliverySubmitted delivery;
    Stage stage;
    std::string active;
    std::string assignee;
    std::string evidence;
};

// 多张工单共用团队的岗位、能力和会话。无工单 ID 的旧事件只作用于构造时指定的默认工单。
class ReviewTeam
{
  public:
    static constexpr std::size_t MaxOrders = ::agent::organization::Workflow::MaxOrders;

    ReviewTeam(std::string order, orchestration::AgentWorld::Post post, TeamRoster roster = TeamRoster(),
               std::chrono::milliseconds timeout = orchestration::Command{}.timeout);

    orchestration::AgentWorld& World();
    const TeamRoster& Roster() const;
    Stage Current() const;
    const std::string& Evidence() const;
    std::optional<OrderSnapshot> LookupOrder(const std::string& order) const;
    std::map<std::string, std::vector<std::string>> AvailableMethods() const;

  private:
    std::string m_default_order;
    TeamRoster m_roster;
    ::agent::organization::Workflow m_workflow;
};

std::unique_ptr<runtime::Agent> MakeAgent(const std::string& role, std::shared_ptr<core::ChatModel> model);

} // namespace agent::hosts::team
