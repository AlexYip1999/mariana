#include "agent/hosts/team/review_team.h"

#include <stdexcept>
#include <utility>

#include "agent/runtime/agent_runner.h"
#include "review_contract.h"

namespace agent::hosts::team
{
namespace
{
std::vector<::agent::organization::Step> ReviewSteps(const TeamRoster& roster)
{
    std::vector<::agent::organization::Step> steps;
    steps.push_back({"verifying", "qa", "verify", "pass", roster.verifiers, true, true});
    steps.push_back({"reviewing", "lead", "review", "approve", {roster.reviewer}, false, true});
    steps.push_back({"building", "builder", "build", "done", {roster.builder}, false, false});
    return steps;
}

Stage ReviewStage(const ::agent::organization::OrderSnapshot& snapshot)
{
    using State = ::agent::organization::Stage;
    switch (snapshot.stage)
    {
        case State::Waiting:
        case State::Running:
        {
            if (snapshot.step == 0)
            {
                return snapshot.stage == State::Waiting ? Stage::Waiting : Stage::Verifying;
            }
            return snapshot.step == 1 ? Stage::Reviewing : Stage::Building;
        }
        case State::Done:
        {
            return Stage::Done;
        }
        case State::Rejected:
        {
            return Stage::Rejected;
        }
        case State::Withdrawn:
        {
            return Stage::Withdrawn;
        }
        case State::Failed:
        {
            return Stage::Failed;
        }
    }
    throw std::logic_error("invalid workflow state");
}
} // namespace

ReviewTeam::ReviewTeam(std::string order, orchestration::AgentWorld::Post post, TeamRoster roster,
                       std::chrono::milliseconds timeout)
    : m_default_order(std::move(order))
    , m_roster(std::move(roster))
    , m_workflow(ReviewSteps(m_roster), std::move(post), timeout, m_default_order)
{}

orchestration::AgentWorld& ReviewTeam::World()
{
    return m_workflow.World();
}

Stage ReviewTeam::Current() const
{
    const auto snapshot = m_workflow.LookupOrder(m_default_order);
    return snapshot ? ReviewStage(*snapshot) : Stage::Empty;
}

const TeamRoster& ReviewTeam::Roster() const
{
    return m_roster;
}

const std::string& ReviewTeam::Evidence() const
{
    return m_workflow.Evidence(m_default_order);
}

std::optional<OrderSnapshot> ReviewTeam::LookupOrder(const std::string& id) const
{
    const auto snapshot = m_workflow.LookupOrder(id);
    if (!snapshot)
    {
        return std::nullopt;
    }
    return OrderSnapshot{snapshot->delivery, ReviewStage(*snapshot), snapshot->active, snapshot->assignee,
                         snapshot->evidence};
}

std::map<std::string, std::vector<std::string>> ReviewTeam::AvailableMethods() const
{
    return m_workflow.AvailableMethods();
}

std::unique_ptr<runtime::Agent> MakeAgent(const std::string& role, std::shared_ptr<core::ChatModel> model)
{
    auto profile = ReviewProfile(role);
    runtime::RunnerDependencies runner;
    runner.model = std::move(model);
    runner.tools = std::make_shared<runtime::ToolRegistry>();
    runner.tool_policy = std::make_shared<runtime::AllowListToolPolicy>(profile.tool_names);
    runner.context_policy = std::make_shared<runtime::KeepRecentTurnsPolicy>();
    runner.tool_output_policy = std::make_shared<runtime::TruncateToolOutputPolicy>();
    runner.tool_scheduler = std::make_shared<runtime::InlineToolScheduler>();
    runner.systems = std::make_shared<core::SystemRegistry>();
    runner.validator = ReviewValidator();

    runtime::AgentDescriptor descriptor;
    descriptor.id.value = role;
    descriptor.name = role;
    runtime::AgentDependencies dependencies;
    dependencies.executor = std::make_shared<runtime::AgentRunner>(std::move(runner));
    return std::make_unique<runtime::Agent>(std::move(descriptor), std::move(profile), std::move(dependencies));
}

} // namespace agent::hosts::team
