#include "agent/hosts/team/review_team.h"

#include <deque>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>

#include <nlohmann/json.hpp>

namespace
{
using namespace agent::orchestration;
using Json = nlohmann::json;

// 离线模拟两个外部成员。只通过请求和结果传递凭据，不创建本地 Agent 或伪造回合。
class SimulatedMember final : public AgentEndpoint
{
  public:
    EndpointResult Execute(const EndpointRequest& request) override
    {
        auto data = Json::parse(request.input);
        if (request.target == "qa" && data.at("action") == "verify" && data.at("method") == "check-links" &&
            data.at("artifact") == "guide-v7.md")
        {
            data["decision"] = "pass";
            data["evidence"] = "links-ok";
        }
        else if (request.target == "builder" && data.at("action") == "build" &&
                 data.at("evidence") == "approved:links-ok")
        {
            data["decision"] = "done";
            data["evidence"] = "built:" + data.at("artifact").get<std::string>();
        }
        else
        {
            throw std::runtime_error("unexpected external task or evidence");
        }
        EndpointResult result;
        result.status = EndpointStatus::Succeeded;
        result.content = data.dump();
        return result;
    }
};

class ReviewerModel final : public agent::core::ChatModel
{
  public:
    agent::core::ChatResponse Chat(const agent::core::ChatRequest& request) override
    {
        auto data = Json::parse(request.messages.back().content);
        if (data.at("action") != "review" || data.at("evidence") != "links-ok")
        {
            throw std::runtime_error("missing QA evidence");
        }
        data["decision"] = "approve";
        data["evidence"] = "approved:" + data.at("evidence").get<std::string>();
        agent::core::ChatResponse reply;
        reply.ok = true;
        reply.content = data.dump();
        reply.finish_reason = "stop";
        return reply;
    }
};
} // namespace

int main()
try
{
    using namespace agent::hosts::team;
    using namespace agent::orchestration;

    std::deque<AgentWorld::Job> jobs;
    ReviewTeam team("order-12",
                    [&](AgentWorld::Job job)
                    {
                        jobs.push_back(std::move(job));
                        return true;
                    });
    auto& world = team.World();
    if (!world.BindEndpoint("qa", std::make_unique<SimulatedMember>()) ||
        !world.Bind("lead", MakeAgent("lead", std::make_shared<ReviewerModel>())) ||
        !world.BindEndpoint("builder", std::make_unique<SimulatedMember>()))
    {
        throw std::runtime_error("could not bind mixed team");
    }

    int turns = 0;
    int external = 0;
    world.Subscribe<CommandResult>(
        [&](const CommandResult& result)
        {
            if (result.status != CommandStatus::Succeeded || result.turn.has_value() != (result.target == "lead"))
            {
                return Reaction::Rejected;
            }
            const auto reply = Json::parse(result.Content());
            std::cout << result.target << (result.turn ? " [Mariana]" : " [simulated external]") << " -> "
                      << reply.at("decision").get<std::string>() << "\n";
            if (result.turn)
            {
                ++turns;
            }
            else
            {
                ++external;
            }
            return Reaction::Applied;
        });
    const DeliverySubmitted delivery{7, "author", "check-links", "guide-v7.md"};
    const MethodAvailable method{"qa", "check-links"};
    if (world.Publish("submit", delivery) != Admission::Accepted ||
        world.Publish("online", method) != Admission::Accepted)
    {
        throw std::runtime_error("could not submit mixed team events");
    }
    for (int batch = 0; batch < 32 && !world.Idle(); ++batch)
    {
        world.Pump();
        if (!jobs.empty())
        {
            auto job = std::move(jobs.front());
            jobs.pop_front();
            job();
        }
    }
    if (!world.Idle() || team.Current() != Stage::Done || team.Evidence() != "built:guide-v7.md" || turns != 1 ||
        external != 2)
    {
        throw std::runtime_error("mixed handoff failed");
    }
    world.Close();
    std::cout << "order-12 v7 complete (" << turns << " runtime turn, " << external << " external jobs) "
              << team.Evidence() << "\n";
    return 0;
}
catch (const std::exception& ex)
{
    std::cerr << "mixed demo: " << ex.what() << "\n";
    return 1;
}
