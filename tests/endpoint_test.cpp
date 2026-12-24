#include <doctest/doctest.h>

#include <chrono>
#include <functional>
#include <future>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "agent/hosts/team/review_team.h"
#include "agent/orchestration/agent_world.h"

namespace
{
using namespace agent::orchestration;
using namespace std::chrono_literals;

class TestEndpoint final : public AgentEndpoint
{
  public:
    using Run = std::function<EndpointResult(const EndpointRequest&)>;

    explicit TestEndpoint(Run run)
        : m_run(std::move(run))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        return m_run(request);
    }

  private:
    Run m_run;
};

std::unique_ptr<AgentEndpoint> Reply(std::string answer)
{
    return std::make_unique<TestEndpoint>(
        [answer = std::move(answer)](const EndpointRequest&)
        {
            return EndpointResult{EndpointStatus::Succeeded, answer, {}, {}};
        });
}

bool RunInline(AgentWorld::Job job)
{
    job();
    return true;
}

void Drain(AgentWorld& world)
{
    for (int i = 0; i < 32 && !world.Idle(); ++i)
    {
        world.Pump();
    }
    REQUIRE(world.Idle());
}

TEST_CASE("an endpoint receives only the remaining budget and returns content without a runtime turn")
{
    AgentWorld::Clock::time_point now{};
    AgentWorld world(RunInline, WorldLimits(),
                     [&]
                     {
                         return now;
                     });
    std::vector<EndpointRequest> calls;
    auto endpoint = std::make_unique<TestEndpoint>(
        [&](const EndpointRequest& request)
        {
            calls.push_back(request);
            return EndpointResult{EndpointStatus::Succeeded, "审核通过", {}, {}};
        });
    REQUIRE(world.BindEndpoint("qa", std::move(endpoint)));
    const Command command{"verify", "qa", "check\nlinks", 50ms};
    REQUIRE(world.Submit(command) == Admission::Accepted);
    CHECK(world.Submit(command) == Admission::Duplicate);
    now += 13ms;
    Drain(world);
    REQUIRE(calls.size() == 1);
    CHECK(calls.front().id == command.id);
    CHECK(calls.front().target == command.target);
    CHECK(calls.front().input == command.input);
    CHECK(calls.front().timeout == 37ms);
    const auto result = world.Lookup(command.id);
    REQUIRE(result);
    CHECK(result->status == CommandStatus::Succeeded);
    CHECK(result->Content() == "审核通过");
    CHECK_FALSE(result->turn);
}

TEST_CASE("terminal endpoint errors release the binding for the next command")
{
    AgentWorld world(RunInline);
    auto endpoint = std::make_unique<TestEndpoint>(
        [](const EndpointRequest& request) -> EndpointResult
        {
            if (request.id == "throw")
            {
                throw std::runtime_error("disconnected");
            }
            EndpointResult result;
            if (request.id == "expired")
            {
                result.status = EndpointStatus::Expired;
            }
            else if (request.id == "cancelled")
            {
                result.status = EndpointStatus::Cancelled;
            }
            else if (request.id == "ok")
            {
                result.status = EndpointStatus::Succeeded;
                result.content = "back online";
            }
            return result;
        });
    REQUIRE(world.BindEndpoint("worker", std::move(endpoint)));
    const char* ids[] = {"throw", "failed", "expired", "cancelled", "ok"};
    for (const auto* id : ids)
    {
        REQUIRE(world.Submit({id, "worker", "task"}) == Admission::Accepted);
    }
    Drain(world);
    CHECK(world.Lookup("throw")->status == CommandStatus::Failed);
    CHECK_FALSE(world.Lookup("throw")->error.empty());
    CHECK(world.Lookup("failed")->status == CommandStatus::Failed);
    CHECK(world.Lookup("expired")->status == CommandStatus::Expired);
    CHECK(world.Lookup("cancelled")->status == CommandStatus::Cancelled);
    CHECK(world.Lookup("ok")->status == CommandStatus::Succeeded);
}

TEST_CASE("an external endpoint sees cancellation and a stale success cannot override the host decision")
{
    AgentWorld::Job held;
    AgentWorld world(
        [&](AgentWorld::Job job)
        {
            held = std::move(job);
            return true;
        });
    std::promise<void> started;
    std::promise<void> release;
    auto permit = release.get_future();
    bool stopped = false;
    auto endpoint = std::make_unique<TestEndpoint>(
        [&](const EndpointRequest& request)
        {
            started.set_value();
            permit.wait_for(3s);
            stopped = request.stop.stop_requested();
            return EndpointResult{
                EndpointStatus::Succeeded, "late", {}, {}, NativeTeamReceipt{{"0123456789ab", "0123456789cd"}}};
        });
    REQUIRE(world.BindEndpoint("worker", std::move(endpoint)));
    const auto subject = world.Entities().Create("worker");
    REQUIRE(world.Submit({"work", "worker", "task"}, subject) == Admission::Accepted);
    world.Pump();
    REQUIRE(held);
    std::jthread worker(std::move(held));
    REQUIRE(started.get_future().wait_for(3s) == std::future_status::ready);
    auto expected = CommandStatus::Cancelled;
    SUBCASE("explicit cancel")
    {
        CHECK(world.Cancel("work"));
    }
    SUBCASE("subject retired and recreated")
    {
        CHECK(world.Entities().Destroy(subject));
        world.Entities().Create("worker");
        expected = CommandStatus::Superseded;
    }
    CHECK_FALSE(world.Idle());
    release.set_value();
    worker.join();
    Drain(world);
    CHECK(stopped);
    CHECK(world.Lookup("work")->status == expected);
    CHECK_FALSE(world.Lookup("work")->native_team);
}

TEST_CASE("endpoint replacement is all or nothing and requires an idle world")
{
    AgentWorld world(RunInline);
    CHECK_FALSE(world.BindEndpoint("worker", nullptr));
    REQUIRE(world.BindEndpoint("worker", Reply("old")));
    std::vector<AgentWorld::EndpointBinding> invalid;
    invalid.push_back({"worker", Reply("new")});
    invalid.push_back({"worker", Reply("duplicate")});
    CHECK_FALSE(world.ReplaceEndpoints(std::move(invalid)));
    const auto replace = [&]
    {
        std::vector<AgentWorld::EndpointBinding> group;
        group.push_back({"worker", Reply("new")});
        return world.ReplaceEndpoints(std::move(group));
    };
    REQUIRE(world.Submit({"one", "worker", "task"}) == Admission::Accepted);
    CHECK_FALSE(replace());
    Drain(world);
    CHECK(world.Lookup("one")->Content() == "old");
    REQUIRE(replace());
    REQUIRE(world.Submit({"two", "worker", "task"}) == Admission::Accepted);
    Drain(world);
    CHECK(world.Lookup("two")->Content() == "new");
}

TEST_CASE("a successful external call must still provide valid evidence for the current revision")
{
    using namespace agent::hosts::team;
    ReviewTeam team("docs", RunInline);
    auto& world = team.World();
    std::string response;
    SUBCASE("malformed reply")
    {
        response = "pass";
    }
    SUBCASE("empty evidence")
    {
        response = R"({"order":"docs","revision":7,"artifact":"guide.md","decision":"pass","evidence":""})";
    }
    SUBCASE("old revision")
    {
        response = R"({"order":"docs","revision":6,"artifact":"guide.md","decision":"pass","evidence":"links-ok"})";
    }
    REQUIRE(world.BindEndpoint("qa", Reply(response)));
    REQUIRE(world.BindEndpoint("lead", Reply("unexpected")));
    REQUIRE(world.Publish("ready", MethodAvailable{"qa", "links"}) == Admission::Accepted);
    REQUIRE(world.Publish("submit", DeliverySubmitted{7, "author", "links", "guide.md"}) == Admission::Accepted);
    Drain(world);
    CHECK(world.Lookup("docs/7/verify")->status == CommandStatus::Succeeded);
    CHECK_FALSE(world.Lookup("docs/7/review"));
    CHECK(team.Current() == Stage::Failed);
}
} // namespace
