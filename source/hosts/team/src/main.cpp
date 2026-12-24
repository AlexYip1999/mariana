#include "agent/hosts/team/review_team.h"
#ifdef AGENT_HAS_ASSEMBLY
#include "agent/hosts/team/team_plan.h"
#endif

#include <deque>
#include <iostream>
#include <memory>
#include <string>
#include <utility>

#include <nlohmann/json.hpp>

namespace
{

// 用确定性模型替换外部服务。下一岗位必须收到上一岗位实际返回的凭据。
class OfflineModel final : public agent::core::ChatModel
{
  public:
    explicit OfflineModel(std::string role, std::string member)
        : m_role(std::move(role))
        , m_member(std::move(member))
    {}

    agent::core::ChatResponse Chat(const agent::core::ChatRequest& request) override
    {
        auto data = nlohmann::json::parse(request.messages.back().content);
        const auto action = data.at("action").get<std::string>();
        const auto evidence = data.at("evidence").get<std::string>();
        if (m_role == "qa" && action == "verify" && data.at("method") == "check-links" &&
            data.at("artifact") == "guide-v7.md")
        {
            data["decision"] = "pass";
            data["evidence"] = "links-ok";
        }
        else if (m_role == "lead" && action == "review" && evidence == "links-ok")
        {
            data["decision"] = "approve";
            data["evidence"] = "approved:links-ok";
        }
        else if (m_role == "builder" && action == "build" && evidence == "approved:links-ok")
        {
            data["decision"] = "done";
            data["evidence"] = "built:guide-v7.md";
        }
        else
        {
            throw std::runtime_error("unexpected role, action or evidence");
        }
        std::cout << m_member << " " << action << " -> " << data.at("decision").get<std::string>() << "\n";
        agent::core::ChatResponse response;
        response.ok = true;
        response.content = data.dump();
        response.finish_reason = "stop";
        return response;
    }

  private:
    std::string m_role;
    std::string m_member;
};

} // namespace

int main(int argc, char** argv)
try
{
    using namespace agent::hosts::team;
    using namespace agent::orchestration;
    TeamRoster roster;
#ifdef AGENT_HAS_ASSEMBLY
    bool preview = false;
    bool configured = false;
    for (int i = 1; i < argc; ++i)
    {
        const std::string option = argv[i];
        if (option == "--plan" && !preview)
        {
            preview = true;
        }
        else if (option == "--config" && !configured && i + 1 < argc)
        {
            roster = LoadRoster(argv[++i]);
            configured = true;
        }
        else
        {
            throw std::invalid_argument("usage: agent-team-demo [--config team.json] [--plan]");
        }
    }
    const TeamPlan plan(roster,
                        [](const std::string& role, const std::string& member)
                        {
                            return std::make_shared<OfflineModel>(role, member);
                        });
    if (preview)
    {
        std::cout << plan.Describe();
        return 0;
    }
#else
    (void)argv;
    if (argc != 1)
    {
        throw std::invalid_argument("team configuration requires AGENT_CORE_BUILD_ASSEMBLY");
    }
#endif
    std::deque<AgentWorld::Job> jobs;
    ReviewTeam team(
        "order-12",
        [&](AgentWorld::Job job)
        {
            jobs.push_back(std::move(job));
            return true;
        },
        roster);
    auto& world = team.World();
#ifdef AGENT_HAS_ASSEMBLY
    if (!plan.Activate(team))
    {
        throw std::runtime_error("failed to activate team");
    }
#else
    const std::string roles[] = {"qa", "lead", "builder"};
    for (const auto& role : roles)
    {
        if (!world.Bind(role, MakeAgent(role, std::make_shared<OfflineModel>(role, role))))
        {
            return 1;
        }
    }
#endif
    const DeliverySubmitted delivery{7, "author", "check-links", "guide-v7.md"};
    if (world.Publish("submit-7", delivery) != Admission::Accepted)
    {
        return 1;
    }
    world.Pump();
    if (team.Current() != Stage::Waiting || !jobs.empty())
    {
        return 1;
    }
    std::cout << "order-12 v7 waiting for check-links (0 model calls)\n";
    const MethodAvailable available{roster.verifiers.front(), "check-links"};
    if (world.Publish("qa-online", available) != Admission::Accepted ||
        world.Publish("qa-online", available) != Admission::Duplicate)
    {
        return 1;
    }
    int executed = 0;
    for (int batch = 0; batch < 32 && !world.Idle(); ++batch)
    {
        world.Pump();
        if (!jobs.empty())
        {
            auto job = std::move(jobs.front());
            jobs.pop_front();
            job();
            ++executed;
        }
    }
    if (!world.Idle() || team.Current() != Stage::Done || executed != 3)
    {
        std::cerr << "workflow did not complete exactly once\n";
        return 1;
    }
    std::cout << "order-12 v7 complete (" << executed << " agent turns) " << team.Evidence() << "\n";
    world.Close();
    return 0;
}
catch (const std::exception& ex)
{
    std::cerr << "team demo: " << ex.what() << "\n";
    return 2;
}
