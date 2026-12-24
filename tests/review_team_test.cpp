#include <doctest/doctest.h>

#include <deque>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "agent/hosts/team/review_team.h"

namespace
{

using namespace agent::hosts::team;
using agent::orchestration::Admission;
using agent::orchestration::AgentWorld;
using agent::orchestration::CommandStatus;
using Json = nlohmann::json;

class RoleModel final : public agent::core::ChatModel
{
  public:
    RoleModel(const std::string& decision, const std::string& evidence)
    {
        reply["decision"] = decision;
        reply["evidence"] = evidence;
    }

    agent::core::ChatResponse Chat(const agent::core::ChatRequest& request) override
    {
        auto answer = Json::parse(request.messages.back().content);
        inputs.push_back(answer);
        answer.update(reply);
        agent::core::ChatResponse response;
        response.ok = true;
        response.content = answer.dump();
        response.finish_reason = "stop";
        return response;
    }

    Json reply;
    std::vector<Json> inputs;
};

struct TeamFixture
{
    std::deque<AgentWorld::Job> jobs;
    ReviewTeam team;
    AgentWorld& world;
    const MethodAvailable ready{"qa", "links"};
    const DeliverySubmitted delivery{7, "author", "links", "v7.md"};
    const std::shared_ptr<RoleModel> qa = std::make_shared<RoleModel>("pass", "links-ok");
    const std::shared_ptr<RoleModel> lead = std::make_shared<RoleModel>("approve", "signed");
    const std::shared_ptr<RoleModel> builder = std::make_shared<RoleModel>("done", "published");

    explicit TeamFixture(TeamRoster roster = TeamRoster())
        : team(
              "docs",
              [this](AgentWorld::Job job)
              {
                  jobs.push_back(std::move(job));
                  return true;
              },
              roster)
        , world(team.World())
    {
        REQUIRE(world.Bind(roster.verifiers.front(), MakeAgent(roster.verifiers.front(), qa)));
        REQUIRE(world.Bind(roster.reviewer, MakeAgent(roster.reviewer, lead)));
        REQUIRE(world.Bind(roster.builder, MakeAgent(roster.builder, builder)));
    }

    void RunNext()
    {
        REQUIRE_FALSE(jobs.empty());
        auto job = std::move(jobs.front());
        jobs.pop_front();
        job();
    }

    void Drain()
    {
        for (int n = 0; n < 32 && !world.Idle(); ++n)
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

    void Start()
    {
        REQUIRE(world.Publish("ready", ready) == Admission::Accepted);
        REQUIRE(world.Publish("submitted", delivery) == Admission::Accepted);
        world.Pump();
        REQUIRE(team.Current() == Stage::Verifying);
        REQUIRE(jobs.size() == 1);
    }
};

TEST_CASE_FIXTURE(TeamFixture,
                  "capability before delivery and duplicate notifications trigger one independent turn per role")
{
    Start();
    CHECK(world.Publish("ready", ready) == Admission::Duplicate);
    CHECK(world.Publish("ready-again", ready) == Admission::Accepted);
    CHECK(world.Publish("resubmit", delivery) == Admission::Accepted);
    Drain();

    REQUIRE(team.Current() == Stage::Done);
    CHECK(team.Evidence() == "published");
    REQUIRE(qa->inputs.size() == 1);
    REQUIRE(lead->inputs.size() == 1);
    REQUIRE(builder->inputs.size() == 1);
    CHECK(qa->inputs[0].at("action") == "verify");
    CHECK(lead->inputs[0].at("action") == "review");
    CHECK(lead->inputs[0].at("evidence") == "links-ok");
    CHECK(builder->inputs[0].at("action") == "build");
    CHECK(builder->inputs[0].at("evidence") == "signed");

    const auto verify = world.Lookup("docs/7/verify");
    const auto review = world.Lookup("docs/7/review");
    const auto build = world.Lookup("docs/7/build");
    REQUIRE(verify.has_value());
    REQUIRE(review.has_value());
    REQUIRE(build.has_value());
    REQUIRE(verify->turn.has_value());
    REQUIRE(review->turn.has_value());
    REQUIRE(build->turn.has_value());
    CHECK(verify->turn->session_id != review->turn->session_id);
    CHECK(verify->turn->session_id != build->turn->session_id);
    CHECK(review->turn->session_id != build->turn->session_id);
}

TEST_CASE_FIXTURE(TeamFixture, "only an independent qualified QA can wake a waiting delivery")
{
    const DeliverySubmitted own{7, "qa", "links", "self.md"};
    const MethodAvailable unauthorized{"author", "links"};
    const MethodAvailable other_method{"qa", "spellcheck"};
    REQUIRE(world.Publish("own", own) == Admission::Accepted);
    REQUIRE(world.Publish("unauthorized", unauthorized) == Admission::Accepted);
    REQUIRE(world.Publish("other", other_method) == Admission::Accepted);
    REQUIRE(world.Publish("submit", delivery) == Admission::Accepted);
    Drain();
    REQUIRE(team.Current() == Stage::Waiting);
    REQUIRE(world.EventReport("own").has_value());
    CHECK(world.EventReport("own")->failed == 1);
    REQUIRE(world.EventReport("unauthorized").has_value());
    CHECK(world.EventReport("unauthorized")->failed == 1);
    CHECK(qa->inputs.empty());
    CHECK_FALSE(world.Lookup("docs/7/verify").has_value());

    REQUIRE(world.Publish("ready", ready) == Admission::Accepted);
    Drain();
    CHECK(team.Current() == Stage::Done);
    REQUIRE(qa->inputs.size() == 1);
    CHECK(qa->inputs[0].at("artifact") == "v7.md");
}

TEST_CASE_FIXTURE(TeamFixture, "successful model turns do not override a business rejection")
{
    bool rejected_by_qa = false;
    SUBCASE("QA rejects")
    {
        qa->reply["decision"] = "reject";
        rejected_by_qa = true;
    }
    SUBCASE("reviewer rejects")
    {
        lead->reply["decision"] = "reject";
    }
    Start();
    Drain();
    CHECK(team.Current() == Stage::Rejected);
    CHECK(qa->inputs.size() == 1);
    CHECK(lead->inputs.size() == (rejected_by_qa ? 0u : 1u));
    CHECK(builder->inputs.empty());
    const auto rejected = world.Lookup(rejected_by_qa ? "docs/7/verify" : "docs/7/review");
    REQUIRE(rejected.has_value());
    CHECK(rejected->status == CommandStatus::Succeeded);
    CHECK_FALSE(world.Lookup("docs/7/build").has_value());
}

TEST_CASE_FIXTURE(TeamFixture, "the team validates QA evidence even when every required JSON key exists")
{
    SUBCASE("wrong revision")
    {
        qa->reply["revision"] = 8;
    }
    SUBCASE("unrelated artifact")
    {
        qa->reply["artifact"] = "other.md";
    }
    SUBCASE("empty evidence")
    {
        qa->reply["evidence"] = "";
    }
    SUBCASE("invalid evidence type")
    {
        qa->reply["evidence"] = true;
    }
    Start();
    Drain();
    CHECK(team.Current() == Stage::Failed);
    CHECK(team.Evidence().empty());
    REQUIRE(world.ResultReport("docs/7/verify").has_value());
    CHECK(world.ResultReport("docs/7/verify")->failed == 1);
    CHECK(lead->inputs.empty());
    CHECK(builder->inputs.empty());
}

TEST_CASE_FIXTURE(TeamFixture, "withdrawal before a late QA completion prevents review and permits the next revision")
{
    Start();
    REQUIRE(world.Publish("withdraw", DeliveryWithdrawn{7}) == Admission::Accepted);
    // The host has accepted withdrawal. The in-flight model still returns success before the next pump.
    RunNext();
    Drain();
    REQUIRE(team.Current() == Stage::Withdrawn);
    const auto stale = world.Lookup("docs/7/verify");
    REQUIRE(stale.has_value());
    CHECK_FALSE(stale->Pending());
    REQUIRE(stale->turn.has_value());
    CHECK(stale->turn->Ok());
    CHECK_FALSE(world.Lookup("docs/7/review").has_value());
    CHECK(lead->inputs.empty());

    const DeliverySubmitted next{8, "author", "links", "v8.md"};
    REQUIRE(world.Publish("resubmit", delivery) == Admission::Accepted);
    REQUIRE(world.Publish("new", next) == Admission::Accepted);
    REQUIRE(world.Publish("stale-withdrawal", DeliveryWithdrawn{7}) == Admission::Accepted);
    Drain();
    CHECK(team.Current() == Stage::Done);
    CHECK(qa->inputs.size() == 2);
    REQUIRE(lead->inputs.size() == 1);
    CHECK(lead->inputs[0].at("revision") == 8);
    REQUIRE(builder->inputs.size() == 1);
    CHECK(builder->inputs[0].at("artifact") == "v8.md");
}

TEST_CASE("configured roles select one independent verifier by ID, regardless of registration and capability order")
{
    TeamRoster roster;
    roster.verifiers = {"qa-z", "author", "qa-a"};
    roster.reviewer = "manager";
    roster.builder = "packager";
    TeamFixture host(roster);
    auto author = std::make_shared<RoleModel>("pass", "own");
    auto independent = std::make_shared<RoleModel>("pass", "independent");
    REQUIRE(host.world.Bind("author", MakeAgent("author", author)));
    REQUIRE(host.world.Bind("qa-a", MakeAgent("qa-a", independent)));
    for (const auto& member : roster.verifiers)
    {
        host.world.Publish(member, MethodAvailable{member, "links"});
    }
    host.world.Publish("submit", host.delivery);
    host.Drain();

    REQUIRE(host.team.Current() == Stage::Done);
    CHECK(author->inputs.empty());
    CHECK(host.qa->inputs.empty());
    CHECK(independent->inputs.size() == 1);
    CHECK(host.world.Lookup("docs/7/verify")->target == "qa-a");
    CHECK(host.world.Lookup("docs/7/review")->target == "manager");
    CHECK(host.world.Lookup("docs/7/build")->target == "packager");
    REQUIRE(host.lead->inputs.size() == 1);
    CHECK(host.lead->inputs.front().at("evidence") == "independent");
}

TEST_CASE("revoked or destroyed QA is replaced without allowing a stale pass to unlock review")
{
    TeamRoster roster;
    roster.verifiers = {"qa", "qa-backup"};
    TeamFixture host(roster);
    auto backup = std::make_shared<RoleModel>("pass", "backup-report");
    REQUIRE(host.world.Bind("qa-backup", MakeAgent("qa-backup", backup)));
    host.Start();
    host.world.Publish("second", MethodAvailable{"qa-backup", "links"});
    SUBCASE("method is lost before a successful result is delivered")
    {
        host.world.Publish("revoked", MethodUnavailable{"qa", "links"});
        host.RunNext();
        REQUIRE(host.qa->inputs.size() == 1);
    }
    SUBCASE("the original entity is retired and its ID reused")
    {
        auto& entities = host.world.Entities();
        for (const auto& member : entities.Query<>())
        {
            if (member.id == "qa")
            {
                REQUIRE(entities.Destroy(member));
                entities.Create(member.id);
            }
        }
        host.world.Publish("stale", host.ready);
        host.RunNext();
        CHECK(host.qa->inputs.empty());
    }
    host.Drain();
    REQUIRE(host.team.Current() == Stage::Done);
    CHECK(backup->inputs.size() == 1);
    REQUIRE(host.lead->inputs.size() == 1);
    CHECK(host.lead->inputs.front().at("evidence") == "backup-report");
    CHECK(host.builder->inputs.size() == 1);
    REQUIRE(host.world.Lookup("docs/7/verify/2").has_value());
    CHECK(host.world.Lookup("docs/7/verify/2")->target == "qa-backup");
}

TEST_CASE_FIXTURE(TeamFixture, "without another qualified QA the same revision waits for a new attempt")
{
    Start();
    world.Publish("offline", MethodUnavailable{"qa", "links"});
    Drain();
    CHECK(team.Current() == Stage::Waiting);
    CHECK(qa->inputs.empty());
    CHECK(lead->inputs.empty());
    world.Publish("restored", ready);
    Drain();
    CHECK(team.Current() == Stage::Done);
    CHECK(qa->inputs.size() == 1);
    REQUIRE(world.Lookup("docs/7/verify/2").has_value());
    CHECK(world.Lookup("docs/7/verify/2")->status == CommandStatus::Succeeded);
}

TEST_CASE("an empty or overlapping roster cannot start")
{
    TeamRoster roster;
    roster.verifiers.clear();
    CHECK_THROWS_AS(TeamFixture{roster}, std::invalid_argument);
    roster.verifiers.push_back(roster.reviewer);
    CHECK_THROWS_AS(TeamFixture{roster}, std::invalid_argument);
}

TEST_CASE_FIXTURE(TeamFixture, "a full verifier queue wakes on capacity without replaying a revoked grant")
{
    const auto capacity = agent::orchestration::WorldLimits{}.max_waiting_per_session;
    for (std::size_t i = 0; i < capacity; ++i)
    {
        REQUIRE(world.Submit({std::to_string(i), "qa", "{}"}) == Admission::Accepted);
    }
    world.Publish("deliver", delivery);
    world.Publish("ready", ready);
    bool revoked = false;
    SUBCASE("authorization was revoked")
    {
        revoked = true;
        world.Publish("revoke", MethodUnavailable{"qa", "links"});
    }
    SUBCASE("authorization remains valid") {}
    world.Pump();
    REQUIRE(team.Current() == Stage::Waiting);
    REQUIRE_FALSE(world.Lookup("docs/7/verify").has_value());
    for (std::size_t i = 0; i < capacity; ++i)
    {
        REQUIRE(world.Cancel(std::to_string(i)));
    }
    Drain();
    CHECK(team.Current() == (revoked ? Stage::Waiting : Stage::Done));
    CHECK(qa->inputs.size() == (revoked ? 0u : 1u));
    CHECK(lead->inputs.size() == (revoked ? 0u : 1u));
}

} // namespace
