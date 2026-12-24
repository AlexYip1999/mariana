#include <doctest/doctest.h>

#include <deque>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "agent/hosts/team/team_plan.h"

namespace
{
using namespace agent::hosts::team;
using namespace agent::orchestration;

class MemberModel final : public agent::core::ChatModel
{
  public:
    explicit MemberModel(std::string name)
        : member(std::move(name))
    {}

    agent::core::ChatResponse Chat(const agent::core::ChatRequest&) override
    {
        agent::core::ChatResponse response;
        response.ok = true;
        response.content =
            R"({"order":"test","revision":1,"artifact":"guide","decision":"pass","evidence":")" + member + R"("})";
        response.finish_reason = "stop";
        return response;
    }

    const std::string member;
};

TEST_CASE("a failed replacement releases prepared members and leaves the complete previous team usable")
{
    std::deque<AgentWorld::Job> jobs;
    ReviewTeam team("test",
                    [&](AgentWorld::Job job)
                    {
                        jobs.push_back(std::move(job));
                        return true;
                    });
    auto& world = team.World();
    int factories = 0;
    const TeamPlan original(team.Roster(),
                            [&](const auto&, const std::string& id)
                            {
                                ++factories;
                                return std::make_shared<MemberModel>("old-" + id);
                            });
    CHECK(original.Describe().find("model.builder@1") != std::string::npos);
    CHECK(factories == 0);
    REQUIRE(original.Activate(team));
    CHECK(factories == 3);

    std::vector<std::weak_ptr<MemberModel>> prepared;
    TeamPlan replacement(team.Roster(),
                         [&](const auto& role, const std::string& id)
                         {
                             if (role == "builder")
                             {
                                 throw std::runtime_error("third member failed");
                             }
                             auto model = std::make_shared<MemberModel>("new-" + id);
                             prepared.push_back(model);
                             return model;
                         });
    CHECK_THROWS_AS(replacement.Activate(team), std::runtime_error);
    REQUIRE(prepared.size() == 2);
    CHECK(prepared[0].expired());
    CHECK(prepared[1].expired());
    const auto members = world.Entities().Query<>();
    REQUIRE(members.size() == 3);
    for (const auto& member : members)
    {
        CHECK(world.Submit({member.id, member.id, "probe"}, member) == Admission::Accepted);
    }
    CHECK_FALSE(original.Activate(team));
    CHECK(factories == 3);
    world.Pump();
    REQUIRE(jobs.size() == 3);
    for (auto& job : jobs)
    {
        job();
    }
    world.Pump();
    world.Pump();
    REQUIRE(world.Idle());
    for (const auto& member : members)
    {
        const auto result = world.Lookup(member.id);
        REQUIRE(result);
        REQUIRE(result->turn);
        REQUIRE(result->status == CommandStatus::Succeeded);
        CHECK(result->turn->content.find("old-" + member.id) != std::string::npos);
    }
    CHECK(original.Activate(team));
    CHECK(factories == 6);
}
} // namespace
