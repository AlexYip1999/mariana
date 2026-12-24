#include <doctest/doctest.h>

#include <chrono>
#include <memory>
#include <string>
#include <utility>

#include "../source/hosts/organization/src/decisions.h"

namespace
{
using namespace agent::hosts::organization;
using namespace agent::orchestration;
using namespace std::chrono_literals;
using Json = nlohmann::json;

Delegate Roster()
{
    Delegate supervisor;
    supervisor.id = "private-root";
    supervisor.engine = "offline";
    supervisor.instructions = "private-role";
    supervisor.context = "private-context";
    supervisor.autonomous = true;
    const auto member = [&](const std::string& name, const std::string& skill)
    {
        Delegate child;
        child.name = name;
        child.engine = "offline";
        child.skills = {skill};
        child.id = "private-" + name;
        child.instructions = "private-child";
        child.context = "private-data";
        child.model = "private-model";
        supervisor.children.push_back(std::move(child));
    };
    member("Alpha", "文案");
    member("Bravo", "设计");
    member("Charlie", "测试");
    member("Delta", "审计");
    return supervisor;
}

const EndpointRequest request{"order", "boss", "private-prompt", 10s, {}};
const Json task = Json::parse(R"({
    "artifact": "create a campaign",
    "goal": "check copy",
    "acceptance": "readable",
    "evidence": "private-delivery",
    "history": "private-history"
})");

struct Adapter
{
    class Endpoint final : public AgentEndpoint
    {
      public:
        explicit Endpoint(Adapter& owner)
            : state(owner)
        {}

        EndpointResult Execute(const EndpointRequest& input) override
        {
            ++state.calls;
            CHECK(input.timeout > 0ms);
            CHECK(input.timeout <= request.timeout);
            CHECK(input.input.find("private-") == std::string::npos);
            state.sent = Json::parse(input.input);
            return state.reply;
        }

      private:
        Adapter& state;
    };

    MemberOptions::Factory Factory()
    {
        return [this](const std::string& name)
        {
            target = name;
            return std::make_unique<Endpoint>(*this);
        };
    }

    EndpointResult reply{EndpointStatus::Succeeded, {}, {}, {}};
    Json sent;
    std::string target;
    int calls = 0;
};

TEST_CASE("offline dispatch can work alone, fan out by ability, join and request a focused correction")
{
    const auto supervisor = Roster();
    std::vector<Assignment> jobs;
    const auto plan = [&](const std::string& goal)
    {
        const Json input{{"artifact", "审计"}, {"goal", goal}};
        REQUIRE(PlanAssignments(supervisor, request, input, jobs).status == EndpointStatus::Succeeded);
        return input;
    };

    plan("问候客户");
    CHECK(jobs.empty());
    plan("自己完成文案");
    CHECK(jobs.empty());
    plan("Alpha 撰写新品发布稿，Bravo 增加封面");
    REQUIRE(jobs.size() == 2);
    CHECK(jobs[0].goal == "Alpha 撰写新品发布稿");
    CHECK(jobs[1].goal == "Bravo 增加封面");
    plan("Sequentially Charlie, Alpha, Bravo");
    REQUIRE(jobs.size() == 3);
    CHECK(jobs[0].member == 2);
    CHECK(jobs[1].after == std::vector<std::size_t>{2});
    CHECK(jobs[2].after == std::vector<std::size_t>{0});

    const auto input = plan("并行完成文案和设计，然后测试，退回文案重做");
    REQUIRE(jobs.size() == 3);
    CHECK(jobs[0].member == 0);
    CHECK(jobs[0].after.empty());
    CHECK(jobs[1].member == 1);
    CHECK(jobs[1].after.empty());
    CHECK(jobs[2].member == 2);
    CHECK(jobs[2].after == std::vector<std::size_t>{0, 1});

    const std::vector<std::string> reports{"a", "b", "c"};
    std::optional<Revision> revise;
    REQUIRE(ReviewAssignments(supervisor, request, input, jobs, reports, std::nullopt, revise).status ==
            EndpointStatus::Succeeded);
    REQUIRE(revise.has_value());
    CHECK(revise->member == 0);
    CHECK(!revise->feedback.empty());
    std::optional<Revision> accepted;
    REQUIRE(ReviewAssignments(supervisor, request, input, jobs, reports, revise, accepted).status ==
            EndpointStatus::Succeeded);
    CHECK_FALSE(accepted.has_value());
}

TEST_CASE("supervisor decisions expose only the approved roster and preserve direct-member numbers")
{
    const auto supervisor = Roster();
    Adapter model;
    auto factory = model.Factory();
    std::vector<Assignment> jobs;
    model.reply.content = R"({"jobs":[]})";
    REQUIRE(PlanAssignments(supervisor, request, task, jobs, factory).status == EndpointStatus::Succeeded);
    CHECK(jobs.empty());
    model.reply.content =
        R"({"jobs":[{"member":3,"goal":"verify","after":[]},{"member":1,"goal":"publish","after":[3]}]})";
    const auto first = PlanAssignments(supervisor, request, task, jobs, factory);
    REQUIRE(first.status == EndpointStatus::Succeeded);
    CHECK(first.content.empty());
    CHECK(model.target == "plan:private-root");
    CHECK(model.sent.at("operation") == "plan");
    CHECK(model.sent.at("members").size() == 4);
    CHECK(model.sent.at("members")[0] == Json::parse(R"({"member":1,"name":"Alpha","skills":["文案"]})"));
    REQUIRE(jobs.size() == 2);
    CHECK(jobs[0].member == 2);
    CHECK(jobs[1].member == 0);
    CHECK(jobs[1].after == std::vector<std::size_t>{2});

    const std::vector<std::string> inputs{"verified", "published"};
    std::optional<Revision> firstCorrection, next;
    model.reply.content = R"({"decision":"revise","member":3,"feedback":"cite sources"})";
    const auto review = [&](const auto& previous, auto& out)
    {
        return ReviewAssignments(supervisor, request, task, jobs, inputs, previous, out, factory);
    };
    REQUIRE(review(std::nullopt, firstCorrection).status == EndpointStatus::Succeeded);
    CHECK(model.target == "review:private-root");
    CHECK(model.sent.at("operation") == "review");
    CHECK(model.sent.at("jobs")[0].at("member") == 3);
    CHECK(model.sent.at("jobs")[0].at("report") == "verified");
    CHECK(model.sent.at("jobs")[1].at("after") == Json::array({3}));
    REQUIRE(firstCorrection.has_value());
    CHECK(firstCorrection->member == 2);
    CHECK(firstCorrection->feedback == "cite sources");
    CHECK(review(firstCorrection, next).error == "ACP: rework_limit");
    CHECK_FALSE(next.has_value());
    model.reply.content = R"({"decision":"accept"})";
    REQUIRE(review(firstCorrection, next).status == EndpointStatus::Succeeded);
    CHECK(model.sent.at("previous").at("feedback") == "cite sources");
    CHECK_FALSE(next.has_value());
}

TEST_CASE("offline delegation preserves subgoals for nested decisions and limits public labels")
{
    auto root = Roster();
    auto& middle = root.children[0];
    middle.autonomous = true;
    middle.children = Roster().children;
    middle.children[0].name = "copywriter";
    const Json taskText{{"artifact", "Alpha 负责文案修改、Bravo 负责测试"}};
    std::vector<Assignment> jobs;
    REQUIRE(PlanAssignments(root, request, taskText, jobs).status == EndpointStatus::Succeeded);
    REQUIRE(!jobs.empty());
    const Json nested{{"artifact", taskText.at("artifact")}, {"goal", jobs[0].goal}};
    REQUIRE(PlanAssignments(middle, request, nested, jobs).status == EndpointStatus::Succeeded);
    REQUIRE(jobs.size() == 1);
    CHECK(jobs[0].member == 0);
    const Json longGoal{{"goal", "文案" + std::string(511, 'a') + "修改"}};
    REQUIRE(PlanAssignments(root, request, longGoal, jobs).status == EndpointStatus::Succeeded);
    REQUIRE(jobs.size() == 1);
    CHECK(jobs[0].goal == "文案");
}

TEST_CASE("invalid plans cannot add members, repeat work, create cycles or replace a parsed field")
{
    const auto supervisor = Roster();
    Adapter model;
    std::vector<Assignment> jobs;
    const std::vector<std::string> invalid{
        "not JSON",
        R"({"jobs":[],"jobs":[]})",
        R"({"jobs":[{"member":1,"member":2,"goal":"x","after":[]}]})",
        R"({"jobs":[{"member":0,"goal":"x","after":[]}]})",
        R"({"jobs":[{"member":5,"goal":"x","after":[]}]})",
        R"({"jobs":[{"member":1.0,"goal":"x","after":[]}]})",
        R"({"jobs":[{"member":1,"goal":" ","after":[]}]})",
        R"({"jobs":[{"member":1,"goal":"x","after":[1]}]})",
        R"({"jobs":[{"member":1,"goal":"x","after":[2]}]})",
        R"({"jobs":[{"member":1,"goal":"x","after":[]},{"member":1,"goal":"y","after":[]}]})",
        R"({"jobs":[{"member":2,"goal":"x","after":[],"model":"unapproved"}]})",
        R"({"jobs":[{"member":1,"goal":"x","after":[]},{"member":2,"goal":"y","after":[]},{"member":3,"goal":"z","after":[2,2]}]})",
        R"({"jobs":[{"member":1,"goal":")" + std::string(513, 'a') + R"(","after":[]}]})",
        std::string(20000, '[')};
    for (const auto& malformed : invalid)
    {
        model.reply.content = malformed;
        jobs.push_back({0, "stale", {}});
        const auto response = PlanAssignments(supervisor, request, task, jobs, model.Factory());
        CHECK(response.status == EndpointStatus::Failed);
        CHECK(response.error == "ACP: assignment_invalid");
        CHECK(response.content.empty());
        CHECK(jobs.empty());
    }
    CHECK(static_cast<std::size_t>(model.calls) == invalid.size());
}

TEST_CASE("reject reviews for unavailable workers, failed model requests and expired budgets")
{
    const auto supervisor = Roster();
    Adapter model;
    std::vector<Assignment> jobs{{0, "task", {}}};
    std::optional<Revision> change;
    for (const auto& body :
         {R"({"decision":"accept","feedback":"oops"})", R"({"decision":"accept","decision":"accept"})",
          R"({"decision":"revise","member":2,"feedback":"not assigned"})",
          R"({"decision":"revise","member":1,"feedback":" "})"})
    {
        model.reply.content = body;
        const auto result = ReviewAssignments(supervisor, request, task, jobs, {"draft"}, {}, change, model.Factory());
        CHECK(result.error == "ACP: review_invalid");
        CHECK_FALSE(change.has_value());
    }
    model.reply = {EndpointStatus::Failed, "discarded", "ACP: model_unavailable", {}};
    const auto failed = PlanAssignments(supervisor, request, task, jobs, model.Factory());
    CHECK(failed.error == "ACP: model_unavailable");
    CHECK(failed.content.empty());
    CHECK(jobs.empty());
    const auto before = model.calls;
    auto run = request;
    run.timeout = 0ms;
    CHECK(PlanAssignments(supervisor, run, task, jobs, model.Factory()).status == EndpointStatus::Expired);
    std::stop_source source;
    source.request_stop();
    run = request;
    run.stop = source.get_token();
    CHECK(PlanAssignments(supervisor, run, task, jobs, model.Factory()).status == EndpointStatus::Cancelled);
    CHECK(model.calls == before);
}
} // namespace
