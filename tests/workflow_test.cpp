#include <doctest/doctest.h>

#include <algorithm>
#include <functional>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "agent/organization/workflow.h"

namespace
{
using namespace agent::organization;
using namespace agent::orchestration;
using Json = nlohmann::json;

class Peer final : public AgentEndpoint
{
  public:
    using Reply = std::function<void(const EndpointRequest&, Json&)>;

    explicit Peer(Reply reply)
        : m_reply(std::move(reply))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        auto doc = Json::parse(request.input);
        m_reply(request, doc);
        return {EndpointStatus::Succeeded, doc.dump(), {}, {}};
    }

  private:
    Reply m_reply;
};

bool Inline(AgentWorld::Job job)
{
    job();
    return true;
}

void Drain(AgentWorld& world)
{
    for (int batch = 0; batch < 2048 && !world.Idle(); ++batch)
    {
        world.Pump();
    }
    REQUIRE(world.Idle());
}

Step Writing()
{
    return {"drafting", "writers", "draft", "written", {"writer"}};
}

Step Editing()
{
    return {"editing", "editors", "edit", "edited", {"editor"}};
}

Step Publishing()
{
    return {"publishing", "writers", "publish", "published", {"writer"}};
}

TEST_CASE("workflow definitions reject ambiguous stages, membership and decisions before binding")
{
    std::vector<Step> steps{Writing(), Editing(), Publishing()};
    REQUIRE_NOTHROW(Workflow::Validate(steps));
    SUBCASE("empty")
    {
        steps.clear();
    }
    SUBCASE("too many stages")
    {
        steps.resize(Workflow::MaxSteps + 1);
    }
    SUBCASE("same name")
    {
        steps[1].name = steps[0].name;
    }
    SUBCASE("ambiguous command id")
    {
        steps[2].action = steps[0].action;
    }
    SUBCASE("action contains path separator")
    {
        steps[1].action = "edit/2";
    }
    SUBCASE("no members")
    {
        steps[1].members.clear();
    }
    SUBCASE("duplicate member")
    {
        steps[1].members.push_back("editor");
    }
    SUBCASE("overlapping roles")
    {
        steps[1].members.push_back("writer");
    }
    SUBCASE("conflicting definition of reused role")
    {
        steps[2].members.push_back("another");
    }
    SUBCASE("method gate after first step")
    {
        steps[1].requires_method = true;
    }
    SUBCASE("reject is never an acceptance decision")
    {
        steps[1].decision = "reject";
    }
    CHECK_THROWS_AS(Workflow::Validate(steps), std::invalid_argument);
}

TEST_CASE("an ungated workflow carries evidence across arbitrary actions and back to the same role")
{
    Workflow flow({Writing(), Editing(), Publishing()}, Inline);
    auto& world = flow.World();
    std::vector<std::string> calls;
    auto reply = [&](const EndpointRequest& request, Json& doc)
    {
        const auto& step = flow.Steps().at(calls.size());
        calls.push_back(request.id + "@" + request.target);
        doc["decision"] = step.decision;
        doc["evidence"] = doc.at("evidence").get<std::string>() + ":" + doc.at("action").get<std::string>();
    };
    REQUIRE(world.BindEndpoint("writer", std::make_unique<Peer>(reply)));
    REQUIRE(world.BindEndpoint("editor", std::make_unique<Peer>(reply)));
    world.Publish("grant", MethodAvailable{"writer", "polish"});
    world.Publish("send", OrderSubmitted{"guide", {3, "human", "", "notes"}});
    Drain(world);
    CHECK(world.EventReport("grant")->failed == 1);
    CHECK(flow.AvailableMethods().empty());
    const auto state = flow.LookupOrder("guide");
    REQUIRE(state);
    CHECK(state->stage == Stage::Done);
    CHECK(state->step == 2);
    CHECK(state->evidence == ":draft:edit:publish");
    CHECK(state->assignee == "writer");
    const std::vector<std::string> expected{"guide/3/draft@writer", "guide/3/edit@editor", "guide/3/publish@writer"};
    CHECK(calls == expected);
    world.Publish("late-withdrawal", OrderWithdrawn{"guide", 3});
    Drain(world);
    CHECK(flow.LookupOrder("guide")->stage == Stage::Done);
    CHECK(flow.Evidence("guide") == state->evidence);
}

TEST_CASE("a prerequisite does not advance on business rejection, wrong decision or invalid evidence")
{
    Workflow flow({Writing(), Editing()}, Inline);
    auto& world = flow.World();
    Json answer;
    answer["decision"] = "written";
    answer["evidence"] = "text";
    auto terminal = Stage::Failed;
    SUBCASE("business rejection")
    {
        answer["decision"] = "reject";
        terminal = Stage::Rejected;
    }
    SUBCASE("decision belongs to another step")
    {
        answer["decision"] = "edited";
    }
    SUBCASE("wrong artifact")
    {
        answer["artifact"] = "other";
    }
    SUBCASE("wrong order")
    {
        answer["order"] = "other";
    }
    SUBCASE("missing evidence")
    {
        answer["evidence"] = "";
    }
    SUBCASE("whitespace is not evidence")
    {
        answer["evidence"] = " \t\r\n\f\v";
    }
    SUBCASE("non-breaking and full-width spaces are not evidence")
    {
        answer["evidence"] = " \u00a0\u3000\n";
    }
    SUBCASE("embedded NUL is invalid even with visible text")
    {
        answer["evidence"] = std::string("before\0after", 12);
    }
    SUBCASE("a rejection must also have a reason")
    {
        answer["decision"] = "reject";
        answer["evidence"] = " \n";
    }
    SUBCASE("evidence over 65536 UTF-8 bytes")
    {
        answer["evidence"] = std::string(65534, 'a') + "文";
    }
    REQUIRE(world.BindEndpoint("writer", std::make_unique<Peer>(
                                             [&](const EndpointRequest&, Json& doc)
                                             {
                                                 doc.update(answer);
                                             })));
    world.Publish("send", OrderSubmitted{"docs", {1, "user", "", "guide"}});
    Drain(world);
    const auto state = flow.LookupOrder("docs");
    REQUIRE(state);
    CHECK(state->stage == terminal);
    CHECK(state->step == 0);
    CHECK_FALSE(world.Lookup("docs/1/edit"));
    CHECK(state->evidence == (terminal == Stage::Rejected ? "text" : ""));
    world.Publish("late-withdrawal", OrderWithdrawn{"docs", 1});
    Drain(world);
    CHECK(flow.LookupOrder("docs")->stage == terminal);
    CHECK(flow.Evidence("docs") == state->evidence);
}

TEST_CASE("a complete 65536 byte planner payload survives JSON escaping and handoff")
{
    Workflow flow({Writing(), Editing()}, Inline);
    auto& world = flow.World();
    const auto plan = Json{{"steps", Json::array()}}.dump();
    const auto evidence = std::string(65536 - plan.size(), ' ') + plan;
    auto reply = [&](const EndpointRequest& request, Json& doc)
    {
        if (request.target == "writer")
        {
            doc["decision"] = "written";
            doc["evidence"] = evidence;
        }
        else
        {
            doc["decision"] = "edited";
        }
    };
    REQUIRE(world.BindEndpoint("writer", std::make_unique<Peer>(reply)));
    REQUIRE(world.BindEndpoint("editor", std::make_unique<Peer>(reply)));
    world.Publish("send", OrderSubmitted{"docs", {1, "user", "", "guide"}});
    Drain(world);
    REQUIRE(flow.LookupOrder("docs")->stage == Stage::Done);
    CHECK(flow.Evidence("docs") == evidence);
}

TEST_CASE("an ambiguous delivery cannot unlock another step or finish an order")
{
    // Use raw replies because a JSON object would already have lost the first occurrence.
    struct RawPeer final : AgentEndpoint
    {
        std::string reply;

        EndpointResult Execute(const EndpointRequest&) override
        {
            return {EndpointStatus::Succeeded, reply, {}, {}};
        }
    };

    auto peer = std::make_unique<RawPeer>();
    const std::string fields = R"("order":"docs","revision":1,"artifact":"guide","decision":"written","evidence":"ok")";
    std::vector<Step> steps{Writing(), Editing()};
    SUBCASE("an approval cannot overwrite a rejection")
    {
        peer->reply = R"({"decision":"reject",)" + fields + "}";
    }
    SUBCASE("escaped duplicate keys must not override an earlier order")
    {
        peer->reply = R"({"ord\u0065r":"other",)" + fields + "}";
    }
    SUBCASE("a duplicate evidence field is invalid even on the final step")
    {
        steps.pop_back();
        peer->reply = R"({"evidence":"",)" + fields + "}";
    }
    SUBCASE("a raw NUL cannot hide trailing data")
    {
        peer->reply = "{" + fields + "}" + '\0' + "ignored";
    }
    Workflow flow(steps, Inline);
    auto& world = flow.World();
    REQUIRE(world.BindEndpoint("writer", std::move(peer)));
    REQUIRE(world.BindEndpoint("editor", std::make_unique<RawPeer>()));
    world.Publish("send", OrderSubmitted{"docs", {1, "user", "", "guide"}});
    Drain(world);
    const auto state = flow.LookupOrder("docs");
    REQUIRE(state);
    CHECK(state->stage == Stage::Failed);
    CHECK(state->step == 0);
    CHECK(state->active.empty());
    CHECK(state->evidence.empty());
    CHECK_FALSE(world.Lookup("docs/1/edit"));
}

TEST_CASE("repeated withdrawals cannot revive a cancelled revision or invalidate a newer one")
{
    auto first = Writing();
    first.requires_method = true;
    Workflow flow({first}, Inline);
    auto& world = flow.World();
    const OrderSubmitted draft{"one", {1, "user", "draft", "text"}};
    world.Publish("submit", draft);
    world.Publish("withdraw", OrderWithdrawn{"one", 1});
    world.Publish("repeat", OrderWithdrawn{"one", 1});
    world.Publish("replay", draft);
    Drain(world);
    const auto cancelled = flow.LookupOrder("one");
    REQUIRE(cancelled);
    CHECK(cancelled->stage == Stage::Withdrawn);
    CHECK(cancelled->step == 0);
    CHECK(cancelled->active.empty());
    CHECK_FALSE(world.Lookup("one/1/draft"));

    world.Publish("new", OrderSubmitted{"one", {2, "user", "draft", "next"}});
    world.Publish("late", OrderWithdrawn{"one", 1});
    Drain(world);
    CHECK(flow.LookupOrder("one")->stage == Stage::Waiting);
    CHECK(flow.LookupOrder("one")->delivery.revision == 2);
}

TEST_CASE("method grants and independent authors limit candidates before any endpoint runs")
{
    auto first = Writing();
    first.requires_method = true;
    first.members = {"z", "a"};
    SUBCASE("a role may explicitly allow its author")
    {
        first.independent = false;
    }
    SUBCASE("other members remain independent") {}
    Workflow flow({first}, Inline);
    auto& world = flow.World();
    auto reply = [](const EndpointRequest& request, Json& doc)
    {
        doc["decision"] = "written";
        doc["evidence"] = request.target;
    };
    REQUIRE(world.BindEndpoint("a", std::make_unique<Peer>(reply)));
    REQUIRE(world.BindEndpoint("z", std::make_unique<Peer>(reply)));
    world.Publish("empty", OrderSubmitted{"bad", {1, "a", "", "guide"}});
    world.Publish("order", OrderSubmitted{"one", {1, "a", "draft", "guide"}});
    world.Publish("self", MethodAvailable{"a", "draft"});
    Drain(world);
    CHECK_FALSE(flow.LookupOrder("bad"));
    REQUIRE(flow.LookupOrder("one"));
    CHECK(flow.LookupOrder("one")->stage == (first.independent ? Stage::Waiting : Stage::Done));
    world.Publish("peer", MethodAvailable{"z", "draft"});
    Drain(world);
    CHECK(flow.Evidence("one") == (first.independent ? "z" : "a"));
    CHECK(flow.LookupOrder("one")->step == 0);
}

TEST_CASE("a single grant wakes 32 waiting orders FIFO through eight steps without starving the last one")
{
    std::vector<Step> steps;
    for (std::size_t i = 0; i < Workflow::MaxSteps; ++i)
    {
        const auto label = "step" + std::to_string(i);
        steps.push_back({label, "writers", label, "ok", {"writer"}, i == 0});
    }
    Workflow flow(steps, Inline);
    auto& world = flow.World();
    std::vector<std::string> started;
    std::size_t count = 0;
    REQUIRE(world.BindEndpoint("writer", std::make_unique<Peer>(
                                             [&](const EndpointRequest&, Json& doc)
                                             {
                                                 ++count;
                                                 if (doc.at("action") == "step0")
                                                 {
                                                     started.push_back(doc.at("order").get<std::string>());
                                                 }
                                                 doc["decision"] = "ok";
                                                 doc["evidence"] = doc.at("action");
                                             })));
    std::vector<std::string> submitted;
    for (std::size_t i = Workflow::MaxOrders; i > 0; --i)
    {
        const auto id = "item" + std::to_string(i);
        submitted.push_back(id);
        world.Publish(id, OrderSubmitted{id, {1, "human", "draft", "guide"}});
    }
    Drain(world);
    REQUIRE(started.empty());
    world.Publish("ready", MethodAvailable{"writer", "draft"});
    Drain(world);
    CHECK(started == submitted);
    CHECK(count == Workflow::MaxOrders * Workflow::MaxSteps);
    for (const auto& id : submitted)
    {
        const auto state = flow.LookupOrder(id);
        REQUIRE(state);
        CHECK(state->stage == Stage::Done);
        CHECK(state->step + 1 == Workflow::MaxSteps);
        CHECK(state->evidence == "step7");
    }
}
} // namespace
