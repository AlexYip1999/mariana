#include <doctest/doctest.h>

#include <cstddef>
#include <deque>
#include <map>
#include <memory>
#include <string>
#include <utility>

#include <nlohmann/json.hpp>

#include "agent/hosts/team/review_team.h"

namespace
{
using namespace agent::hosts::team;
using namespace agent::orchestration;
using Json = nlohmann::json;

struct Member final : AgentEndpoint
{
    std::map<std::string, int>& calls;

    explicit Member(std::map<std::string, int>& log)
        : calls(log)
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        ++calls[request.id];
        auto doc = Json::parse(request.input);
        const auto key = doc.at("order").get<std::string>() + "/" + std::to_string(doc.at("revision").get<int>());
        const auto action = doc.at("action");
        if (action == "verify" && doc.at("evidence") == "")
        {
            doc["decision"] = "pass";
            doc["evidence"] = "verified " + key;
        }
        else if (action == "review" && doc.at("evidence") == "verified " + key)
        {
            doc["decision"] = "approve";
            doc["evidence"] = "approved " + key;
        }
        else if (action == "build" && doc.at("evidence") == "approved " + key)
        {
            doc["decision"] = "done";
            doc["evidence"] = "built " + key;
        }
        if (doc.at("artifact") == "invalid")
        {
            doc["evidence"] = "";
        }
        return {EndpointStatus::Succeeded, doc.dump(), {}, {}};
    }
};

struct Orders
{
    std::map<std::string, int> calls;
    std::deque<AgentWorld::Job> jobs;
    ReviewTeam team;
    AgentWorld& world;

    Orders()
        : team("primary",
               [this](AgentWorld::Job job)
               {
                   jobs.push_back(std::move(job));
                   return true;
               })
        , world(team.World())
    {
        REQUIRE(world.BindEndpoint("qa", std::make_unique<Member>(calls)));
        REQUIRE(world.BindEndpoint("lead", std::make_unique<Member>(calls)));
        REQUIRE(world.BindEndpoint("builder", std::make_unique<Member>(calls)));
    }

    void Submit(const std::string& id, int revision = 1, const std::string& artifact = "guide")
    {
        const OrderSubmitted event{id, {revision, "author", "links", artifact}};
        REQUIRE(world.Publish("submit/" + id + "/" + std::to_string(revision), event) == Admission::Accepted);
    }

    void RunNext()
    {
        REQUIRE(!jobs.empty());
        auto job = std::move(jobs.front());
        jobs.pop_front();
        job();
    }

    void Drain()
    {
        for (int i = 0; i < 1024 && !world.Idle(); ++i)
        {
            world.Pump();
            if (!jobs.empty())
            {
                RunNext();
            }
        }
        REQUIRE(world.Idle());
        REQUIRE(jobs.empty());
    }
};

TEST_CASE_FIXTURE(Orders, "one capability event wakes a full roster of orders, preserving each chain exactly once")
{
    for (std::size_t i = 0; i < ReviewTeam::MaxOrders; ++i)
    {
        Submit(std::to_string(i));
    }
    Submit("overflow");
    Drain();
    CHECK_FALSE(team.LookupOrder("overflow"));
    REQUIRE(world.EventReport("submit/overflow/1")->failed == 1);
    CHECK(team.Current() == Stage::Empty);
    CHECK(calls.empty());

    world.Publish("online", MethodAvailable{"qa", "links"});
    world.Pump();
    CHECK(jobs.size() == 1);
    // 同一次唤醒按提交顺序派单，后提交的 29 号不会挤到前 16 名。
    REQUIRE(team.LookupOrder("9")->stage == Stage::Verifying);
    REQUIRE(team.LookupOrder("29")->stage == Stage::Waiting);
    CHECK(team.LookupOrder("29")->active.empty());
    CHECK(team.LookupOrder("29")->assignee.empty());
    Drain();
    REQUIRE(calls.size() == ReviewTeam::MaxOrders * 3);
    for (std::size_t i = 0; i < ReviewTeam::MaxOrders; ++i)
    {
        const auto id = std::to_string(i);
        auto snapshot = team.LookupOrder(id);
        REQUIRE(snapshot);
        CHECK(snapshot->stage == Stage::Done);
        CHECK(snapshot->evidence == "built " + id + "/1");
        CHECK(calls.at(id + "/1/verify") == 1);
        CHECK(calls.at(id + "/1/review") == 1);
        CHECK(calls.at(id + "/1/build") == 1);
    }
    Submit("29", 2);
    Drain();
    CHECK(team.LookupOrder("29")->evidence == "built 29/2");
}

TEST_CASE_FIXTURE(Orders, "order updates and withdrawals isolate both queued and running jobs from legacy events")
{
    const DeliverySubmitted first{1, "author", "links", "guide"};
    world.Publish("legacy", first);
    world.Publish("same", OrderSubmitted{"primary", first});
    world.Publish("conflict", OrderSubmitted{"primary", {1, "author", "links", "wrong"}});
    Submit("second");
    world.Publish("online", MethodAvailable{"qa", "links"});
    world.Pump();
    REQUIRE(world.EventReport("conflict")->failed == 1);
    CHECK(team.Current() == Stage::Verifying);
    CHECK(team.LookupOrder("primary")->active == "primary/1/verify");
    CHECK(team.LookupOrder("second")->assignee == "qa");
    world.Publish("withdraw", OrderWithdrawn{"second", 1});
    Submit("primary", 2);
    RunNext();
    Drain();

    REQUIRE(team.Current() == Stage::Done);
    CHECK(team.Evidence() == "built primary/2");
    CHECK(team.LookupOrder("second")->stage == Stage::Withdrawn);
    CHECK(team.LookupOrder("second")->active.empty());
    CHECK_FALSE(world.Lookup("primary/1/review"));
    CHECK_FALSE(calls.contains("second/1/verify"));

    Submit("second", 2);
    world.Publish("old-withdraw", OrderWithdrawn{"second", 1});
    world.Publish("legacy-withdraw", DeliveryWithdrawn{2});
    Drain();
    CHECK(team.LookupOrder("second")->evidence == "built second/2");
    CHECK(team.Evidence() == "built primary/2");
}

TEST_CASE_FIXTURE(Orders, "a failed delivery and a revoked grant cannot affect a sibling's accepted evidence")
{
    Submit("broken", 1, "invalid");
    Submit("sibling");
    world.Publish("ready", MethodAvailable{"qa", "links"});
    world.Pump();
    world.Publish("revoke", MethodUnavailable{"qa", "links"});
    Drain();
    CHECK(team.LookupOrder("broken")->stage == Stage::Waiting);
    CHECK(team.LookupOrder("sibling")->stage == Stage::Waiting);
    REQUIRE(calls.empty());
    world.Publish("restore", MethodAvailable{"qa", "links"});
    Drain();
    CHECK(team.LookupOrder("broken")->stage == Stage::Failed);
    CHECK(team.LookupOrder("sibling")->stage == Stage::Done);
    CHECK(team.LookupOrder("sibling")->evidence == "built sibling/1");
    CHECK(calls.at("sibling/1/verify/2") == 1);
    CHECK_FALSE(calls.contains("broken/1/review"));
}

TEST_CASE_FIXTURE(Orders, "a malformed work item does not abort dispatching the rest of a batch")
{
    Submit("bad", 1, "\xff");
    Submit("good");
    world.Publish("ready", MethodAvailable{"qa", "links"});
    Drain();
    CHECK(team.LookupOrder("bad")->stage == Stage::Failed);
    CHECK_FALSE(world.Lookup("bad/1/verify"));
    CHECK(team.LookupOrder("good")->evidence == "built good/1");
}

TEST_CASE_FIXTURE(Orders, "full downstream sessions retain validated evidence beyond the delivery retry budget")
{
    Submit("primary");
    world.Publish("online", MethodAvailable{"qa", "links"});
    world.Pump();
    RunNext();
    world.Pump(1);
    std::string blocked;
    Stage pending;
    SUBCASE("review queue full")
    {
        blocked = "lead";
        pending = Stage::Reviewing;
    }
    SUBCASE("builder queue full")
    {
        world.Pump();
        RunNext();
        world.Pump(1);
        blocked = "builder";
        pending = Stage::Building;
    }

    const WorldLimits limits;
    for (std::size_t i = 0; i < limits.max_waiting_per_session; ++i)
    {
        REQUIRE(world.Submit({"busy" + std::to_string(i), blocked, "busy"}) == Admission::Accepted);
    }
    for (std::size_t i = 0; i <= limits.max_delivery_attempts; ++i)
    {
        world.Pump();
    }
    auto snapshot = team.LookupOrder("primary");
    REQUIRE(snapshot);
    CHECK(snapshot->stage == pending);
    CHECK(snapshot->active.empty());
    CHECK(snapshot->assignee.empty());

    for (std::size_t i = 0; i < limits.max_waiting_per_session; ++i)
    {
        REQUIRE(world.Cancel("busy" + std::to_string(i)));
    }
    Drain();
    CHECK(team.Evidence() == "built primary/1");
    CHECK(calls.size() == 3);
}
} // namespace
