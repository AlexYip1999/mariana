#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <map>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>

#include "../source/hosts/organization/src/acp_code.h"
#include "../source/hosts/organization/src/offline_work.h"
#include "../source/hosts/organization/src/planner_adapter.h"
#include "../source/hosts/organization/src/subteam.h"
#include "agent/hosts/organization/batch.h"
#include "agent/hosts/organization/session.h"

namespace
{
using agent::hosts::organization::Session;
using namespace std::chrono_literals;
using Json = nlohmann::json;

TEST_CASE("offline exercise pacing is optional, bounded and interrupted by the endpoint stop token")
{
    using agent::hosts::organization::OfflineWork;
    using agent::orchestration::EndpointRequest;
    using agent::orchestration::EndpointStatus;
    using Clock = std::chrono::steady_clock;

    std::stop_source stop;
    EndpointRequest request{"task", "agent", "", 0ms, stop.get_token()};
    CHECK_FALSE(OfflineWork(request, nullptr).has_value());
    constexpr const char* invalidSettings[] = {"", "0", "-1", "49", "3001", "50ms", "9999999999999"};
    for (const auto* invalid : invalidSettings)
    {
        CHECK_FALSE(OfflineWork(request, invalid).has_value());
    }
    const auto expired = OfflineWork(request, "50");
    REQUIRE(expired.has_value());
    CHECK(expired->status == EndpointStatus::Expired);

    request.timeout = 5s;
    const auto start = Clock::now();
    CHECK_FALSE(OfflineWork(request, "50").has_value());
    CHECK(Clock::now() - start >= 50ms);
    std::jthread cancel(
        [&]
        {
            std::this_thread::sleep_for(20ms);
            stop.request_stop();
        });
    const auto waiting = Clock::now();
    const auto cancelled = OfflineWork(request, "3000");
    REQUIRE(cancelled.has_value());
    CHECK(cancelled->status == EndpointStatus::Cancelled);
    CHECK(Clock::now() - waiting < 2s);
}

Json Definition()
{
    return Json::parse(R"({
        "id": "studio",
        "name": "文档团队",
        "steps": [
            {
                "name": "draft", "role": "writer", "action": "write", "decision": "ready",
                "requires_method": true,
                "members": [
                    {
                        "id": "author", "label": "撰稿", "engine": "offline",
                        "instructions": "secret-prompt", "context": "secret-source"
                    }
                ]
            },
            {
                "name": "publish", "role": "editor", "action": "edit", "decision": "ship",
                "members": [
                    {
                        "id": "chief", "label": "编辑", "engine": "offline"
                    }
                ]
            }
        ]
    })");
}

TEST_CASE("plan and runtime expose only public metadata and matching workflow state")
{
    const auto definition = Definition();
    const auto plan = Session::Plan(definition);
    CHECK(plan.at("name") == "文档团队");
    CHECK(plan.at("steps").at(0).at("members").at(0).size() == 3);
    CHECK(plan.dump().find("secret-") == std::string::npos);
    CHECK(plan.dump().find("instructions") == std::string::npos);
    CHECK(plan.dump().find("context") == std::string::npos);
    Session session(definition);
    CHECK(session.Snapshot() == plan);

    session.Dispatch("issue", "proof", "校对两段文字");
    session.Dispatch("issue", "proof", "校对两段文字");
    CHECK_THROWS_AS(session.Dispatch("issue", "proof", "不同的内容"), std::invalid_argument);
    CHECK_THROWS_AS(session.Dispatch("issue", "other", "校对两段文字"), std::invalid_argument);
    REQUIRE(session.Wait(1s));
    const auto waiting = session.Snapshot();
    CHECK(waiting.at("idle") == true);
    REQUIRE(waiting.at("tasks").size() == 1);
    CHECK(waiting.at("tasks").at(0).at("stage") == "waiting");
    CHECK(waiting.at("tasks").at(0).at("history").empty());
    CHECK_THROWS_AS(session.SetMethod("chief", "proof", true), std::invalid_argument);
    session.SetMethod("author", "proof", true);
    session.SetMethod("author", "proof", true);
    REQUIRE(session.Wait(3s));
    session.Dispatch("issue", "proof", "校对两段文字");
    const auto done = session.Snapshot();
    CHECK(done.dump().find("secret-") == std::string::npos);
    CHECK(done.at("methods").at("author").size() == 1);
    REQUIRE(done.at("tasks").size() == 1);
    const auto& task = done.at("tasks").at(0);
    CHECK(task.at("stage") == "done");
    CHECK(task.at("step") == 1);
    CHECK(task.at("assignee") == "chief");
    CHECK(task.at("active") == "");
    CHECK(task.at("result") == "simulated:校对两段文字");
    const auto& history = task.at("history");
    REQUIRE(history.size() == 2);
    CHECK(history.at(0).at("id") == "issue/1/write");
    CHECK(history.at(0).at("target") == "author");
    CHECK(history.at(1).at("target") == "chief");
    CHECK(history.at(1).at("status") == "succeeded");
    CHECK(history.at(1).at("error") == "");
    CHECK_FALSE(history.at(1).contains("code"));
    CHECK_THROWS_AS(session.Cancel("issue"), std::invalid_argument);
}

TEST_CASE("a withdrawn task stays withdrawn after a pool wakes and an identical delivery is retried")
{
    Session session(Definition());
    session.SetMethod("author", "proof", true);
    session.SetMethod("author", "proof", false);
    session.Dispatch("skip", "proof", "abc");
    session.Cancel("skip");
    session.Cancel("skip");
    session.SetMethod("author", "proof", true);
    session.Dispatch("skip", "proof", "abc");
    REQUIRE(session.Wait(1s));
    const auto task = session.Snapshot().at("tasks").at(0);
    CHECK(task.at("stage") == "withdrawn");
    CHECK(task.at("history").empty());
}

TEST_CASE("an ungated workflow can reuse a role for multiple different steps")
{
    auto definition = Definition();
    auto& steps = definition["steps"];
    steps[0]["requires_method"] = false;
    auto copy = steps[0];
    copy["name"] = "fix";
    copy["action"] = "revise";
    copy["decision"] = "revised";
    steps.push_back(copy);
    Session session(definition);
    session.Dispatch("doc", "", "abc");
    REQUIRE(session.Wait(2s));
    const auto status = session.Snapshot();
    CHECK(status.at("methods").is_object());
    CHECK(status.at("methods").empty());
    const auto& task = status.at("tasks").at(0);
    CHECK(task.at("stage") == "done");
    CHECK(task.at("step") == 2);
    REQUIRE(task.at("history").size() == 3);
    CHECK(task.at("history").at(2).at("id") == "doc/1/revise");

    steps[2]["members"][0]["context"] = "other-secret";
    CHECK_THROWS_AS(Session::Plan(definition), std::invalid_argument);
}

TEST_CASE("plan rejects unsupported and ambiguous bindings before starting workers")
{
    auto definition = Definition();
    auto& step = definition["steps"][0];
    auto& member = step["members"][0];
    SUBCASE("no arbitrary process entry")
    {
        member["executable"] = "unsafe";
    }
    SUBCASE("empty label")
    {
        member["label"] = "   ";
    }
    SUBCASE("unknown engine")
    {
        member["engine"] = "unknown";
    }
    SUBCASE("delegation cannot run on the offline endpoint")
    {
        member["nativeTeam"] = true;
    }
    SUBCASE("delegation requires a real boolean")
    {
        member["engine"] = "dsh";
        member["nativeTeam"] = "true";
    }
    SUBCASE("non-string context")
    {
        member["context"] = Json::object();
    }
    SUBCASE("oversize context")
    {
        member["context"] = std::string(32769, 'a');
    }
    SUBCASE("unsupported gate")
    {
        definition["steps"][1]["requires_method"] = true;
    }
    SUBCASE("invalid boolean")
    {
        step["requires_method"] = 1;
    }
    SUBCASE("duplicate action")
    {
        step["action"] = "edit";
    }
    SUBCASE("reserved decision")
    {
        step["decision"] = "reject";
    }
    SUBCASE("bad identifier")
    {
        member["id"] = "member/step";
    }
    CHECK_THROWS_AS(Session::Plan(definition), std::invalid_argument);
    CHECK_THROWS_AS(Session{definition}, std::invalid_argument);
}

TEST_CASE("team delegation is opt-in on an external member and does not publish private data")
{
    auto definition = Definition();
    auto& member = definition["steps"][0]["members"][0];
    member["engine"] = "codex";
    const auto original = Session::Plan(definition);
    member["nativeTeam"] = false;
    CHECK(Session::Plan(definition) == original);
    member["nativeTeam"] = true;
    const auto view = Session::Plan(definition);
    CHECK(view.at("steps").at(0).at("members").at(0).at("nativeTeam") == true);
    CHECK(view.dump().find("secret-") == std::string::npos);
}

TEST_CASE("invalid input cannot leave tasks or claims")
{
    Session session(Definition());
    CHECK_THROWS_AS(session.Dispatch("bad/id", "m", "task"), std::invalid_argument);
    CHECK_THROWS_AS(session.Dispatch("doc", "", "task"), std::invalid_argument);
    CHECK_THROWS_AS(session.Dispatch("doc", "m", " "), std::invalid_argument);
    CHECK_THROWS_AS(session.Dispatch("doc", "m", "\xFF"), std::invalid_argument);
    CHECK_THROWS_AS(session.Dispatch("doc", "m", std::string(8193, 'x')), std::invalid_argument);
    CHECK_THROWS_AS(session.Cancel("doc"), std::invalid_argument);
    CHECK_THROWS_AS(session.SetMethod("author", "", true), std::invalid_argument);
    CHECK_THROWS_AS(session.Wait(-1ms), std::invalid_argument);
    CHECK(session.Snapshot() == Session::Plan(Definition()));
}

TEST_CASE("one method event wakes all 32 orders even beyond the initial session queue")
{
    Session session(Definition());
    for (int n = 0; n < 32; ++n)
    {
        session.Dispatch("task-" + std::to_string(n), "translate", "text");
    }
    CHECK_THROWS_AS(session.Dispatch("excess", "translate", "text"), std::runtime_error);
    session.Dispatch("task-0", "translate", "text");
    session.SetMethod("author", "translate", true);
    REQUIRE(session.Wait(5s));
    const auto status = session.Snapshot();
    REQUIRE(status.at("tasks").size() == 32);
    for (const auto& task : status.at("tasks"))
    {
        CHECK(task.at("stage") == "done");
        CHECK(task.at("history").size() == 2);
    }
}

// The batch is private to the interactive Hub host. Exercise its native subscriptions
// without a browser, the adapter process or external model credentials.
using agent::hosts::organization::Batch;
using namespace agent::orchestration;

Json BatchPlan()
{
    return Json::parse(R"({
        "id":"dispatch", "text":"检查战斗结果", "steps":[
            {
                "id":"D1", "memberId":"dev", "name":"开发", "engine":"offline", "instructions":"private",
                "goal":"整理数据", "acceptance":"输入完整", "after":[]
            },
            {
                "id":"D2", "memberId":"qa", "name":"测试", "engine":"offline",
                "goal":"核对回合", "acceptance":"包含差异", "after":[]
            },
            {
                "id":"D3", "memberId":"dev", "name":"开发", "engine":"offline", "instructions":"private",
                "goal":"汇总", "acceptance":"包含两份交付", "after":["D1","D2"]
            },
            {
                "id":"D4", "memberId":"qa", "name":"测试", "engine":"offline",
                "goal":"复核", "acceptance":"附结论", "after":["D3"]
            }
        ]
    })");
}

class ScriptedSeat : public AgentEndpoint
{
  public:
    using Reply = std::function<void(const EndpointRequest&, Json&)>;

    explicit ScriptedSeat(Reply reply, std::optional<NativeTeamReceipt> receipt = std::nullopt)
        : m_reply(std::move(reply))
        , m_receipt(std::move(receipt))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        Json answer;
        answer["order"] = request.id;
        answer["decision"] = "approved";
        answer["evidence"] = request.id + "-result";
        m_reply(request, answer);
        const auto body = answer.is_string() ? answer.get<std::string>() : answer.dump();
        return {EndpointStatus::Succeeded, body, {}, {}, m_receipt};
    }

  private:
    Reply m_reply;
    std::optional<NativeTeamReceipt> m_receipt;
};

Batch::Factory Seats(ScriptedSeat::Reply reply)
{
    return [reply = std::move(reply)](const auto&)
    {
        return std::make_unique<ScriptedSeat>(reply);
    };
}

Json Specialists()
{
    return Json::parse(R"([
        {
            "agentId":"agent/editor/profile", "name":"Editor", "engine":"offline", "instructions":"secret-edit",
            "subteam":[{
                "agentId":"agent/check/profile", "name":"QA", "engine":"offline", "context":"secret-qa"
            }]
        },
        {
            "agentId":"agent/design/profile", "name":"Designer", "engine":"offline", "context":"secret-design"
        }
    ])");
}

const Json delegated = Json::array({"agent/check/profile", "agent/editor/profile", "agent/design/profile"});

TEST_CASE("session and batch progress use the outer command even when a nested task runs or revises")
{
    bool autonomous = false;
    SUBCASE("fixed roster") {}
    SUBCASE("supervisor review")
    {
        autonomous = true;
    }
    std::mutex lock;
    Json streams = Json::object();
    const auto observe = [&](const std::string& command, const std::string& target, const Json& event)
    {
        std::lock_guard guard(lock);
        streams[command][target].push_back(event);
    };
    const auto configure = [autonomous](Json& member)
    {
        member["subteam"] = Specialists();
        member["autonomous"] = autonomous;
        member["goal"] = "Editor then Designer, rework Editor";
    };
    auto definition = Definition();
    configure(definition["steps"][0]["members"][0]);
    Session session(definition, observe);
    session.SetMethod("author", "proof", true);
    session.Dispatch("work", "proof", "private-artifact");
    REQUIRE(session.Wait(3s));
    CHECK(session.Snapshot().at("tasks")[0].at("stage") == "done");

    auto input = BatchPlan();
    configure(input["steps"][0]);
    configure(input["steps"][2]);
    Batch batch(input, {}, observe);
    REQUIRE(batch.Wait(3s));
    CHECK(batch.Snapshot().at("stage") == "done");

    std::lock_guard guard(lock);
    REQUIRE(streams.size() == 6);
    CHECK(streams.dump().find("private") == std::string::npos);
    CHECK(streams.dump().find("secret-") == std::string::npos);
    CHECK(streams.dump().find("simulated:") == std::string::npos);
    for (const auto& [command, targets] : streams.items())
    {
        REQUIRE(targets.size() == 1);
        if (targets.contains("qa") || targets.contains("chief"))
        {
            const auto& activity = targets.begin().value();
            REQUIRE(activity.size() == 2);
            CHECK(activity.at(0) == Json::parse(R"({"kind":"started","agentId":""})"));
            CHECK(activity.at(1) == Json::parse(R"({"kind":"reported","agentId":""})"));
            continue;
        }
        const auto& events = targets.at(command == "work/1/write" ? "author" : "dev");
        std::map<std::string, int> reports;
        int revisions = 0;
        for (const auto& event : events)
        {
            if (event.at("kind") == "reported")
            {
                ++reports[event.at("agentId").get<std::string>()];
            }
            if (event.at("kind") == "returned")
            {
                ++revisions;
                CHECK(event.at("agentId") == "agent/editor/profile");
            }
        }
        CHECK(revisions == (autonomous ? 1 : 0));
        CHECK(reports["agent/check/profile"] == 1);
        CHECK(reports["agent/editor/profile"] == (autonomous ? 2 : 1));
        CHECK(reports["agent/design/profile"] == (autonomous ? 2 : 1));
    }
    CHECK(streams.contains("work/1/write"));
    CHECK(streams.contains("D1"));
    CHECK(streams.contains("D2"));
    CHECK(streams.contains("D3"));
    CHECK(streams.contains("D4"));
}

TEST_CASE("batch progress arrives while a specialist is executing and does not complete its order")
{
    std::mutex lock;
    std::condition_variable changed;
    bool started = false;
    bool release = false;
    auto input = BatchPlan();
    auto& steps = input["steps"];
    steps = Json::array({steps.at(0)});
    steps[0]["subteam"] = Json::array({Specialists().at(1)});
    const auto observe = [&](const std::string& command, const std::string&, const Json& event)
    {
        if (command == "D1" && event.at("kind") == "started" && event.at("agentId") == "agent/design/profile")
        {
            std::lock_guard guard(lock);
            started = true;
            changed.notify_all();
        }
    };
    const auto answer = [&](const EndpointRequest& request, Json& response)
    {
        if (request.target == "agent/design/profile")
        {
            std::unique_lock guard(lock);
            changed.wait_for(guard, 3s,
                             [&]
                             {
                                 return release;
                             });
            response = "design report";
        }
    };
    Batch batch(input, Seats(answer), observe);
    {
        std::unique_lock guard(lock);
        REQUIRE(changed.wait_for(guard, 2s,
                                 [&]
                                 {
                                     return started;
                                 }));
    }
    const auto live = batch.Snapshot();
    CHECK(live.at("stage") == "running");
    CHECK_FALSE(live.at("steps")[0].contains("delegated"));
    {
        std::lock_guard guard(lock);
        release = true;
        changed.notify_all();
    }
    REQUIRE(batch.Wait(3s));
    CHECK(batch.Snapshot().at("stage") == "done");
}

TEST_CASE("the same nested team is simulated in ordered and event-driven workflows without ACP")
{
    auto definition = Definition();
    auto& member = definition["steps"][0]["members"][0];
    member["subteam"] = Specialists();
    member["goal"] = "manual task";
    Session session(definition);
    session.SetMethod("author", "proof", true);
    session.Dispatch("work", "proof", "abc");
    REQUIRE(session.Wait(3s));
    const auto state = session.Snapshot();
    const auto& history = state.at("tasks")[0].at("history");
    REQUIRE(history.size() == 2);
    CHECK(history[0].at("delegated") == delegated);
    CHECK_FALSE(history[1].contains("delegated"));
    CHECK(state.at("tasks")[0].at("result") == "simulated:abc");
    CHECK(state.dump().find("secret-") == std::string::npos);
    CHECK(state.dump().find("reports") == std::string::npos);

    auto batchPlan = BatchPlan();
    batchPlan["steps"][0]["subteam"] = Specialists();
    batchPlan["steps"][2]["subteam"] = Specialists();
    Batch batch(batchPlan);
    REQUIRE(batch.Wait(3s));
    const auto done = batch.Snapshot();
    CHECK(done.at("stage") == "done");
    CHECK(done.at("steps")[0].at("delegated") == delegated);
    CHECK(done.at("steps")[2].at("delegated") == delegated);
    CHECK_FALSE(done.at("steps")[1].contains("delegated"));
    CHECK(done.dump().find("secret-") == std::string::npos);
}

TEST_CASE("external subteam models and names are public while role prompts and memory stay private")
{
    auto definition = Definition();
    auto& member = definition["steps"][0]["members"][0];
    member["engine"] = "codex";
    member["model"] = "lead[low]";
    member["subteam"] = Specialists();
    auto& children = member["subteam"];
    children[0]["engine"] = "dsh";
    children[0]["model"] = "vendor/model-1";
    children[0]["subteam"][0]["engine"] = "claude-code";
    children[1]["engine"] = "codex";
    const auto view = Session::Plan(definition);
    const auto& seat = view.at("steps")[0].at("members")[0];
    CHECK(seat.at("model") == "lead[low]");
    CHECK(seat.at("subteam")[0].at("model") == "vendor/model-1");
    CHECK(seat.at("subteam")[0].at("subteam")[0].at("name") == "QA");
    CHECK(view.dump().find("secret-") == std::string::npos);
    member["nativeTeam"] = true;
    CHECK_THROWS_AS(Session::Plan(definition), std::invalid_argument);
    member["nativeTeam"] = false;
    children[1]["model"] = "--invalid";
    CHECK_THROWS_AS(Session::Plan(definition), std::invalid_argument);
}

TEST_CASE("invalid nested teams fail before constructing any workers")
{
    auto team = Specialists();
    SUBCASE("same agent in a different branch")
    {
        team[1]["agentId"] = "agent/check/profile";
    }
    SUBCASE("implicit change from simulated to external")
    {
        team[1]["engine"] = "dsh";
    }
    SUBCASE("native and configured delegation cannot be nested")
    {
        team[0]["nativeTeam"] = true;
    }
    SUBCASE("model for offline seat")
    {
        team[0]["model"] = "unsupported";
    }
    SUBCASE("oversize context")
    {
        team[0]["subteam"][0]["context"] = std::string(32769, 'a');
    }
    SUBCASE("third descendant layer")
    {
        team[0]["subteam"][0]["subteam"] = Specialists();
        team[0]["subteam"][0]["subteam"][0]["agentId"] = "new";
    }
    SUBCASE("fifth direct member")
    {
        for (int i = 2; i <= 4; ++i)
        {
            team.push_back(Specialists()[1]);
            team[i]["agentId"] = "extra" + std::to_string(i);
        }
    }
    SUBCASE("ninth delegated member")
    {
        for (int i = 0; i < 3; ++i)
        {
            team.push_back(Specialists()[0]);
            team.back()["agentId"] = "branch" + std::to_string(i);
            team.back()["subteam"][0]["agentId"] = "leaf" + std::to_string(i);
        }
        team.erase(1);
        team[0]["subteam"].push_back(Specialists()[1]);
    }
    auto definition = Definition();
    definition["steps"][0]["members"][0]["subteam"] = team;
    CHECK_THROWS_AS(Session::Plan(definition), std::invalid_argument);
    auto input = BatchPlan();
    input["steps"][0]["subteam"] = team;
    input["steps"][2]["subteam"] = team;
    bool created = false;
    Batch::Factory factory = [&](const std::string&)
    {
        created = true;
        return std::unique_ptr<AgentEndpoint>{};
    };
    CHECK_THROWS_AS(Batch(input, factory), std::invalid_argument);
    CHECK_FALSE(created);
}

TEST_CASE("child reports go only to the immediate lead and never to a sibling or the next order")
{
    auto plan = BatchPlan();
    auto& steps = plan["steps"];
    steps.erase(3);
    steps.erase(2);
    steps[0]["subteam"] = Specialists();
    steps[0]["context"] = "secret-lead";
    steps[1]["after"] = Json::array({"D1"});
    std::map<std::string, Json> inputs;
    Json calls = Json::array();
    Batch batch(plan, Seats(
                          [&](const EndpointRequest& request, Json& reply)
                          {
                              calls.push_back(request.target);
                              inputs[request.target] = Json::parse(request.input);
                              if (request.target.starts_with("agent/"))
                              {
                                  reply = "report by " + request.target;
                              }
                          }));
    REQUIRE(batch.Wait(3s));
    const auto state = batch.Snapshot();
    REQUIRE(state.at("stage") == "done");
    CHECK(state.at("steps")[0].at("delegated") == delegated);
    CHECK(calls == Json::array({"agent/check/profile", "agent/editor/profile", "agent/design/profile", "dev", "qa"}));
    CHECK(Json(inputs).dump().find("secret-") == std::string::npos);
    const auto& leaf = inputs.at("agent/check/profile");
    CHECK(leaf == inputs.at("agent/design/profile"));
    CHECK(leaf.at("goal") == steps[0]["goal"]);
    CHECK_FALSE(leaf.contains("reports"));
    const auto& editor = inputs.at("agent/editor/profile").at("reports");
    REQUIRE(editor.size() == 1);
    CHECK(editor[0].at("report") == "report by agent/check/profile");
    const auto& lead = inputs.at("dev").at("reports");
    REQUIRE(lead.size() == 2);
    CHECK(lead[0].at("report") == "report by agent/editor/profile");
    CHECK(lead[1].at("name") == "Designer");
    CHECK_FALSE(inputs.at("qa").contains("reports"));
    CHECK(inputs.at("qa").at("evidence").at("D1") == "D1-result");
    CHECK(state.dump().find("report by") == std::string::npos);
}

TEST_CASE("a bad child report blocks its lead, siblings and all dependent orders")
{
    auto plan = BatchPlan();
    auto& steps = plan["steps"];
    steps.erase(3);
    steps.erase(2);
    steps[0]["subteam"] = Specialists();
    steps[1]["after"] = Json::array({"D1"});
    int calls = 0;
    Batch batch(plan, Seats(
                          [&](const EndpointRequest&, Json& reply)
                          {
                              ++calls;
                              reply = "   ";
                          }));
    REQUIRE(batch.Wait(3s));
    const auto state = batch.Snapshot();
    CHECK(calls == 1);
    CHECK(state.at("stage") == "failed");
    CHECK_FALSE(state.at("steps")[0].contains("delegated"));
    CHECK(state.at("steps")[1].at("status") == "cancelled");
}

TEST_CASE("cancelling a nested run suppresses late reports and keeps manual task data isolated")
{
    Json row;
    row["subteam"] = Specialists();
    auto options = agent::hosts::organization::MemberOptions::Parse(row, true, false);
    std::stop_source stop;
    Json seen;
    int calls = 0;
    const auto factory = Seats(
        [&](const EndpointRequest& request, Json& reply)
        {
            ++calls;
            seen = Json::parse(request.input);
            reply = "late report";
            stop.request_stop();
        });
    auto team = options.Wrap(factory("root"), "manual task", factory);
    const auto input = R"({"artifact":"A","evidence":"B","other":"secret","method":"private"})";
    const auto expired = team->Execute({"id", "root", input, 0ms, stop.get_token()});
    CHECK(expired.status == EndpointStatus::Expired);
    CHECK(calls == 0);
    const auto result = team->Execute({"id", "root", input, 3s, stop.get_token()});
    CHECK(calls == 1);
    CHECK(seen == Json::parse(R"({"artifact":"A","evidence":"B","goal":"manual task"})"));
    CHECK(result.status == EndpointStatus::Cancelled);
    CHECK(result.delegated.empty());
    CHECK(result.content.empty());
}

TEST_CASE("approved orders fan out and join only their declared deliveries without any polling")
{
    std::mutex lock;
    std::condition_variable bothStarted;
    std::map<std::string, Json> requests;
    bool parallel = true;
    Batch batch(BatchPlan(), Seats(
                                 [&](const EndpointRequest& request, Json&)
                                 {
                                     std::unique_lock guard(lock);
                                     requests[request.id] = Json::parse(request.input);
                                     if (request.id == "D1" || request.id == "D2")
                                     {
                                         bothStarted.notify_all();
                                         if (!bothStarted.wait_for(guard, 2s,
                                                                   [&]
                                                                   {
                                                                       return requests.contains("D1") &&
                                                                              requests.contains("D2");
                                                                   }))
                                         {
                                             parallel = false;
                                         }
                                     }
                                 }));
    REQUIRE(batch.Wait(5s));
    const auto result = batch.Snapshot();
    REQUIRE(result.at("stage") == "done");
    CHECK(result.dump().find("private") == std::string::npos);
    CHECK(parallel);
    REQUIRE(requests.size() == 4);
    CHECK(requests.at("D1").at("evidence").empty());
    CHECK(requests.at("D3").at("evidence") == Json::parse(R"({"D1":"D1-result","D2":"D2-result"})"));
    CHECK(requests.at("D4").at("evidence") == Json::parse(R"({"D3":"D3-result"})"));
    CHECK(requests.at("D4").at("goal") == "复核");
    CHECK(requests.at("D4").at("acceptance") == "附结论");
    REQUIRE(result.at("events").size() == 8);
    CHECK(result.at("events")[4].at("id") == "D3");
    CHECK(result.at("events")[4].at("status") == "running");
    batch.Cancel();
    CHECK(batch.Snapshot() == result);
}

TEST_CASE("batch delivers the approved criteria and the complete revision note to the worker")
{
    auto input = BatchPlan();
    const auto criteria = std::string(1024, 'A') + " 核对反馈「" + std::string(2048, 'B') + "」。";
    input["steps"][0]["acceptance"] = criteria;
    std::string received;
    Batch batch(input, Seats(
                           [&](const EndpointRequest& request, Json&)
                           {
                               if (request.id == "D1")
                               {
                                   received = Json::parse(request.input).at("acceptance").get<std::string>();
                               }
                           }));
    REQUIRE(batch.Wait(5s));
    CHECK(batch.Snapshot().at("stage") == "done");
    CHECK(received == criteria);
}

TEST_CASE("a reused seat serializes independent orders, offline receipts retain exact dependencies")
{
    auto input = BatchPlan();
    input["steps"][0]["context"] = "private-skill";
    input["steps"][2]["context"] = "private-skill";
    input["steps"][2]["after"] = Json::array();
    input["steps"][3]["after"] = Json::array({"D3"});
    Batch batch(input);
    REQUIRE(batch.Wait(5s));
    const auto result = batch.Snapshot();
    REQUIRE(result.at("stage") == "done");
    CHECK(result.dump().find("private-skill") == std::string::npos);
    bool devDone = false;
    for (const auto& item : result.at("events"))
    {
        if (item.at("id") == "D1" && item.at("status") == "succeeded")
        {
            devDone = true;
        }
        if (item.at("id") == "D3" && item.at("status") == "running")
        {
            CHECK(devDone);
        }
    }
    const auto delivered = result.at("steps")[3].at("result").get<std::string>();
    CHECK(delivered.starts_with("simulated:D4"));
    CHECK(delivered.find("D3") != std::string::npos);
    CHECK(delivered.find("D2") == std::string::npos);
}

TEST_CASE("member context stays out of batch orders, downstream dependencies and snapshots")
{
    auto input = BatchPlan();
    std::string context = "private-skill 角色";
    context.resize(32768, 'x');
    for (auto& step : input["steps"])
    {
        step["context"] = step.at("memberId") == "dev" ? context : "private-memory";
    }
    Batch batch(input, Seats(
                           [](const EndpointRequest& request, Json& reply)
                           {
                               // Echo the public payload, including direct predecessor deliveries.
                               reply["evidence"] = request.input;
                           }));
    REQUIRE(batch.Wait(5s));
    const auto result = batch.Snapshot();
    REQUIRE(result.at("stage") == "done");
    CHECK(result.dump().find("private") == std::string::npos);
    CHECK(result.dump().find("context") == std::string::npos);
}

TEST_CASE("invalid graph or conflicting member cannot start even an independent root")
{
    auto input = BatchPlan();
    SUBCASE("self dependency")
    {
        input["steps"][3]["after"] = Json::array({"D4"});
    }
    SUBCASE("forward reference")
    {
        input["steps"][1]["after"] = Json::array({"D3"});
    }
    SUBCASE("duplicate edge")
    {
        input["steps"][2]["after"] = Json::array({"D2", "D2"});
    }
    SUBCASE("duplicate delivery id")
    {
        input["steps"][3]["id"] = "D1";
    }
    SUBCASE("oversized acceptance with feedback")
    {
        input["steps"][3]["acceptance"] = std::string(4097, 'x');
    }
    SUBCASE("same identity with different instructions")
    {
        input["steps"][2]["instructions"] = "other";
    }
    SUBCASE("offline member cannot delegate")
    {
        input["steps"][0]["nativeTeam"] = true;
        input["steps"][2]["nativeTeam"] = true;
    }
    SUBCASE("same identity with different delegation settings")
    {
        input["steps"][0]["engine"] = "claude-code";
        input["steps"][2]["engine"] = "claude-code";
        input["steps"][0]["nativeTeam"] = true;
    }
    SUBCASE("delegation must be boolean")
    {
        input["steps"][0]["nativeTeam"] = 1;
    }
    SUBCASE("same identity with different private context")
    {
        input["steps"][0]["context"] = "first";
        input["steps"][2]["context"] = "second";
    }
    SUBCASE("invalid member context")
    {
        Json context;
        SUBCASE("oversize UTF-8 byte count")
        {
            context = std::string(32766, 'x') + "角";
        }
        SUBCASE("object")
        {
            context = Json::object();
        }
        SUBCASE("embedded NUL")
        {
            context = std::string("a\0b", 3);
        }
        SUBCASE("malformed UTF-8")
        {
            context = "\xff";
        }
        input["steps"][1]["context"] = context;
        input["steps"][3]["context"] = context;
    }
    SUBCASE("invalid utf-8 in dependent order")
    {
        input["steps"][3]["goal"] = "\xff";
    }
    SUBCASE("no work")
    {
        input["steps"] = Json::array();
    }
    bool created = false;
    Batch::Factory factory = [&](const std::string&)
    {
        created = true;
        return std::unique_ptr<AgentEndpoint>{};
    };
    CHECK_THROWS_AS(Batch(input, factory), std::invalid_argument);
    CHECK_FALSE(created);
}

TEST_CASE("delegation receipts are verified independently of model text and do not flow to dependent orders")
{
    auto input = BatchPlan();
    auto& rows = input["steps"];
    rows.erase(3);
    rows.erase(2);
    rows[0]["engine"] = "codex";
    rows[0]["nativeTeam"] = true;
    rows[1]["after"] = Json::array({"D1"});
    std::optional<NativeTeamReceipt> proof = NativeTeamReceipt{{"abcdef012345", "0123456789ab"}};
    bool accepted = false;
    SUBCASE("two distinct children")
    {
        accepted = true;
    }
    SUBCASE("missing proof even when model claims success")
    {
        proof.reset();
    }
    SUBCASE("duplicate child")
    {
        proof->children[1] = proof->children[0];
    }
    SUBCASE("unredacted id")
    {
        proof->children[1] = "private-session";
    }
    SUBCASE("invalid digest")
    {
        proof->children[1] = "eeeeeeeeeeeF";
    }
    std::string downstream;
    const auto respond = [&](const EndpointRequest& request, Json& answer)
    {
        if (request.id == "D1")
        {
            answer["evidence"] = "Both children finished.";
        }
        else
        {
            downstream = request.input;
        }
    };
    Batch batch(input,
                [&](const std::string& id)
                {
                    return std::make_unique<ScriptedSeat>(respond, id == "dev" ? proof : std::nullopt);
                });
    REQUIRE(batch.Wait(5s));
    const auto snapshot = batch.Snapshot();
    const auto& step = snapshot.at("steps").at(0);
    if (accepted)
    {
        CHECK(snapshot.at("stage") == "done");
        CHECK(step.at("nativeTeam").at("children") == proof->children);
        CHECK(downstream.find("Both children finished.") != std::string::npos);
        CHECK(downstream.find("abcdef012345") == std::string::npos);
    }
    else
    {
        CHECK(snapshot.at("stage") == "failed");
        CHECK(step.at("code") == "native_unverified");
        CHECK_FALSE(step.contains("nativeTeam"));
        CHECK(snapshot.at("steps").at(1).at("status") == "cancelled");
        CHECK(snapshot.dump().find("private-session") == std::string::npos);
        CHECK(downstream.empty());
    }
}

TEST_CASE("only complete adapter failures with a known public code can cross the host boundary")
{
    using agent::hosts::organization::PublicAcpCode;
    CommandResult result;
    result.status = CommandStatus::Failed;
    constexpr const char* allowed[] = {
        "agreement_required",  "authentication_required", "model_unavailable",     "engine_error",
        "adapter_unavailable", "session/new_failed",      "session/prompt_failed", "tools_disallowed",
        "input_limit",         "native_unavailable",      "native_unverified",     "native_limit",
        "native_failed",       "assignment_invalid",      "review_invalid",        "rework_limit",
        "dispatch_report",
    };
    for (const auto code : allowed)
    {
        result.error = std::string("ACP: ") + code;
        CHECK(PublicAcpCode(result) == code);
        result.error.push_back('\0');
        CHECK(PublicAcpCode(result).empty());
    }
    constexpr const char* denied[] = {
        "ACP: agreement_required\n", "ACP: engine_error: private", "ACP: unknown",
        " ACP: model_unavailable",   "ACP:engine_error",           "engine_error",
        "acp: engine_error",
    };
    for (const auto error : denied)
    {
        result.error = error;
        CHECK(PublicAcpCode(result).empty());
    }
    result.error = "ACP: authentication_required";
    result.status = CommandStatus::Cancelled;
    CHECK(PublicAcpCode(result).empty());
}

TEST_CASE("a failed batch step exposes only the safe adapter code and no diagnostics")
{
    Batch batch(BatchPlan(), Seats(
                                 [](const EndpointRequest& request, Json&)
                                 {
                                     throw std::runtime_error(request.id == "D1" ? "ACP: agreement_required"
                                                                                 : "ACP: engine_error private");
                                 }));
    REQUIRE(batch.Wait(5s));
    const auto snapshot = batch.Snapshot();
    const auto& steps = snapshot.at("steps");
    CHECK(steps.at(0).at("code") == "agreement_required");
    CHECK_FALSE(steps.at(1).contains("code"));
    CHECK_FALSE(steps.at(2).contains("code"));
    CHECK(snapshot.dump().find("private") == std::string::npos);
    CHECK(snapshot.dump().find("ACP:") == std::string::npos);
}

TEST_CASE("rejected and malformed results never feed dependents, sibling orders still finish")
{
    std::string mode;
    SUBCASE("explicit rejection")
    {
        mode = "reject";
    }
    SUBCASE("stale worker")
    {
        mode = "wrong id";
    }
    SUBCASE("no evidence")
    {
        mode = "empty";
    }
    SUBCASE("unicode whitespace is not a delivery")
    {
        mode = "whitespace";
    }
    SUBCASE("a raw NUL may not hide trailing content")
    {
        mode = "nul";
    }
    SUBCASE("ambiguous decision")
    {
        mode = "duplicate";
    }
    SUBCASE("unexpected field")
    {
        mode = "extra";
    }
    SUBCASE("oversize result")
    {
        mode = "oversize";
    }
    const auto reply = [&](const EndpointRequest& request, Json& response)
    {
        if (request.id != "D1")
        {
            return;
        }
        response["decision"] = mode == "reject" ? "reject" : "approved";
        response["order"] = mode == "wrong id" ? "D4" : "D1";
        response["evidence"] = mode == "empty" ? " " : "explanation";
        if (mode == "whitespace")
        {
            response["evidence"] = "\u3000 \u00a0";
        }
        if (mode == "nul")
        {
            response = response.dump() + '\0' + "trailing";
        }
        if (mode == "duplicate")
        {
            response = R"({"order":"D1","decision":"reject","decision":"approved","evidence":"work"})";
        }
        if (mode == "extra")
        {
            response["engine"] = "codex";
        }
        if (mode == "oversize")
        {
            response["evidence"] = std::string(8193, 'x');
        }
    };
    Batch batch(BatchPlan(), Seats(reply));
    REQUIRE(batch.Wait(5s));
    const auto result = batch.Snapshot();
    const auto& steps = result.at("steps");
    CHECK(result.at("stage") == (mode == "reject" ? "rejected" : "failed"));
    CHECK(steps[0]["result"] == (mode == "reject" ? "explanation" : ""));
    CHECK(steps[1]["status"] == "succeeded");
    CHECK(steps[2]["status"] == "cancelled");
    CHECK(steps[3]["status"] == "cancelled");
    CHECK(result.at("events").size() == 6);
}

TEST_CASE("cancellation suppresses late answers and never starts downstream orders")
{
    std::atomic_int calls = 0;
    Batch batch(BatchPlan(),
                Seats(
                    [&](const EndpointRequest& request, Json&)
                    {
                        ++calls;
                        const auto deadline = std::chrono::steady_clock::now() + 2s;
                        while (!request.stop.stop_requested() && std::chrono::steady_clock::now() < deadline)
                        {
                            std::this_thread::sleep_for(1ms);
                        }
                    }));
    batch.Cancel();
    batch.Cancel();
    REQUIRE(batch.Wait(5s));
    const auto result = batch.Snapshot();
    CHECK(result.at("stage") == "withdrawn");
    CHECK(calls.load() <= 2);
    CHECK(result.at("events").size() == 6);
    for (const auto& step : result.at("steps"))
    {
        CHECK(step["status"] == "cancelled");
        CHECK(step["result"] == "");
    }
}

TEST_CASE("planner adapter validates configuration, binds host envelope, preserves reject and rejects mixed or duplicate replies")
{
    using agent::hosts::organization::ParsePlannerAdapter;
    using agent::hosts::organization::PlannerAdapterConfig;
    using agent::hosts::organization::WrapPlannerEndpoint;
    using agent::orchestration::AgentEndpoint;
    using agent::orchestration::EndpointRequest;
    using agent::orchestration::EndpointResult;
    using agent::orchestration::EndpointStatus;

    auto plannerDef = Json::parse(R"({
        "id": "planner-1",
        "name": "项目",
        "plannerAdapter": { "version": 1, "schemaVersion": 1 },
        "steps": [{
            "name": "plan", "role": "planner", "action": "plan", "decision": "proposed",
            "members": [{ "id": "lead", "label": "助理", "engine": "codex", "instructions": "plan" }]
        }]
    })");
    const auto cfg = ParsePlannerAdapter(plannerDef);
    REQUIRE(cfg.has_value());
    CHECK(cfg->version == 1);
    CHECK(cfg->schema_version == 1);
    CHECK_NOTHROW(Session::Plan(plannerDef));

    {
        auto badVersion = plannerDef;
        badVersion["plannerAdapter"]["version"] = 2;
        CHECK_THROWS_AS(Session::Plan(badVersion), std::invalid_argument);
    }
    {
        auto badSchema = plannerDef;
        badSchema["plannerAdapter"]["schemaVersion"] = 99;
        CHECK_THROWS_AS(Session::Plan(badSchema), std::invalid_argument);
    }
    {
        auto extraKey = plannerDef;
        extraKey["plannerAdapter"]["extra"] = true;
        CHECK_THROWS_AS(Session::Plan(extraKey), std::invalid_argument);
    }
    {
        auto offlinePlanner = plannerDef;
        offlinePlanner["steps"][0]["members"][0]["engine"] = "offline";
        CHECK_THROWS_AS(Session::Plan(offlinePlanner), std::invalid_argument);
    }
    {
        auto nonPlanner = Definition();
        nonPlanner["plannerAdapter"] = {{"version", 1}, {"schemaVersion", 1}};
        CHECK_THROWS_AS(Session::Plan(nonPlanner), std::invalid_argument);
    }

    class StubEndpoint final : public AgentEndpoint
    {
      public:
        explicit StubEndpoint(std::string payload)
            : m_payload(std::move(payload))
        {}
        EndpointResult Execute(const EndpointRequest&) override
        {
            return {EndpointStatus::Succeeded, m_payload, {}, {}, {}, {}, {}};
        }

      private:
        std::string m_payload;
    };

    const Json workflowInput = {
        {"order", "task-42"},
        {"revision", 3},
        {"artifact", "实现看板接口"},
        {"method", ""},
        {"action", "plan"},
        {"evidence", ""},
    };
    std::stop_source stop;
    EndpointRequest req{"task-42/3/plan", "lead", workflowInput.dump(), 5s, stop.get_token()};

    // 1. Valid business JSON -> host binds order, revision, artifact, decision=proposed, evidence.
    {
        const std::string body = R"({"steps":[{"id":"D1","groupId":"g1","memberId":"m1","goal":"g","acceptance":"a","reason":"r","after":[]}]})";
        auto endpoint = WrapPlannerEndpoint(std::make_unique<StubEndpoint>(body), *cfg);
        const auto res = endpoint->Execute(req);
        REQUIRE(res.status == EndpointStatus::Succeeded);
        const auto out = Json::parse(res.content);
        CHECK(out.at("order") == "task-42");
        CHECK(out.at("revision") == 3);
        CHECK(out.at("artifact") == "实现看板接口");
        CHECK(out.at("decision") == "proposed");
        CHECK(Json::parse(out.at("evidence").get<std::string>()) == Json::parse(body));
    }

    // 2. Explicit reject -> host binds decision=reject and preserves reason in evidence.
    {
        auto endpoint = WrapPlannerEndpoint(
            std::make_unique<StubEndpoint>(R"({"decision":"reject","reason":"缺少验收标准"})"), *cfg);
        const auto res = endpoint->Execute(req);
        REQUIRE(res.status == EndpointStatus::Succeeded);
        const auto out = Json::parse(res.content);
        CHECK(out.at("order") == "task-42");
        CHECK(out.at("revision") == 3);
        CHECK(out.at("artifact") == "实现看板接口");
        CHECK(out.at("decision") == "reject");
        CHECK(out.at("evidence") == "缺少验收标准");
    }

    // 3. Reject mixed legacy fields, duplicate keys, extra fields, schemaVersion in v1, blank reject reason, invalid JSON.
    const std::vector<std::string> invalidPayloads = {
        R"({"order":"task-42","steps":[{"id":"D1"}]})",
        R"({"order":"other","revision":99,"artifact":"hijack","decision":"proposed","evidence":"{}"})",
        R"({"steps":[{"id":"D1"}],"steps":[{"id":"D2"}]})",
        R"({"steps":[{"id":"D1","id":"D2"}]})",
        R"({"schemaVersion":1,"steps":[{"id":"D1"}]})",
        R"({"steps":[]})",
        R"({"decision":"proposed","steps":[{"id":"D1"}]})",
        R"({"decision":"reject","reason":"   "})",
        R"({"decision":"reject","reason":"bad","extra":1})",
        "not json",
    };
    for (const auto& bad : invalidPayloads)
    {
        auto endpoint = WrapPlannerEndpoint(std::make_unique<StubEndpoint>(bad), *cfg);
        const auto res = endpoint->Execute(req);
        CHECK(res.status == EndpointStatus::Failed);
        CHECK(res.error == "ACP: planner_protocol");
    }

    // 4. Cancelled request suppresses reply.
    {
        stop.request_stop();
        EndpointRequest cancelledReq{"task-42/3/plan", "lead", workflowInput.dump(), 5s, stop.get_token()};
        auto endpoint = WrapPlannerEndpoint(std::make_unique<StubEndpoint>(R"({"steps":[{"id":"D1"}]})"), *cfg);
        const auto res = endpoint->Execute(cancelledReq);
        CHECK(res.status == EndpointStatus::Cancelled);
    }

    // 5. Schema v2 supports plan and clarification, rejects model-supplied nodeId.
    {
        PlannerAdapterConfig v2{1, 2};
        std::stop_source active;
        EndpointRequest v2req{"task-42/3/plan", "lead", workflowInput.dump(), 5s, active.get_token()};
        auto clarify = WrapPlannerEndpoint(
            std::make_unique<StubEndpoint>(
                R"({"schemaVersion":2,"kind":"clarification","rationale":"缺币种","questions":["请确认结算币种"]})"),
            v2);
        const auto res = clarify->Execute(v2req);
        REQUIRE(res.status == EndpointStatus::Succeeded);
        const auto out = Json::parse(res.content);
        CHECK(out.at("decision") == "proposed");
        CHECK(Json::parse(out.at("evidence").get<std::string>()).at("kind") == "clarification");

        auto forgedNodeId = WrapPlannerEndpoint(
            std::make_unique<StubEndpoint>(
                R"({"schemaVersion":2,"kind":"plan","strategy":"single_owner","rationale":"r","steps":[{"id":"D1","nodeId":"forged"}]})"),
            v2);
        CHECK(forgedNodeId->Execute(v2req).status == EndpointStatus::Failed);
    }
}

TEST_CASE("segmented batch pauses on humanGate without running downstream and reused nodes skip execution")
{
    using agent::hosts::organization::Batch;
    using agent::orchestration::EndpointRequest;
    using agent::orchestration::EndpointResult;
    using agent::orchestration::EndpointStatus;

    std::atomic_int d1Calls = 0;
    std::atomic_int d2Calls = 0;
    std::atomic_int d3Calls = 0;
    auto factory = [&](const std::string&) -> std::unique_ptr<agent::orchestration::AgentEndpoint>
    {
        class SegEndpoint final : public agent::orchestration::AgentEndpoint
        {
          public:
            SegEndpoint(std::atomic_int& c1, std::atomic_int& c2, std::atomic_int& c3)
                : m_c1(c1)
                , m_c2(c2)
                , m_c3(c3)
            {}
            EndpointResult Execute(const EndpointRequest& req) override
            {
                if (req.id == "D1") ++m_c1;
                if (req.id == "D2") ++m_c2;
                if (req.id == "D3") ++m_c3;
                const auto payload = Json::parse(req.input);
                Json reply = {{"order", req.id},
                              {"decision", "approved"},
                              {"evidence", "out:" + req.id + (payload.contains("contract") ? ":contract" : "")}};
                return {EndpointStatus::Succeeded, reply.dump(), {}, {}, {}, {}, {}};
            }

          private:
            std::atomic_int& m_c1;
            std::atomic_int& m_c2;
            std::atomic_int& m_c3;
        };
        return std::make_unique<SegEndpoint>(d1Calls, d2Calls, d3Calls);
    };

    // Segment 1: D1 has humanGate, D2 is independent parallel, D3 depends on D1 and D2.
    const Json seg1 = Json::parse(R"({
        "id": "batch-seg-1",
        "text": "月报",
        "contract": "sales@1",
        "segmented": true,
        "segment": "seg_1",
        "steps": [
            { "id": "D1", "memberId": "m1", "name": "分析师", "engine": "offline", "goal": "算金额", "acceptance": "a", "after": [], "humanGate": true },
            { "id": "D2", "memberId": "m2", "name": "设计", "engine": "offline", "goal": "做封面", "acceptance": "a", "after": [] },
            { "id": "D3", "memberId": "m3", "name": "编辑", "engine": "offline", "goal": "汇总", "acceptance": "a", "after": ["D1", "D2"] }
        ]
    })");
    Batch batch1(seg1, factory);
    REQUIRE(batch1.Wait(5s));
    const auto snap1 = batch1.Snapshot();
    CHECK(snap1.at("stage") == "segment_done");
    CHECK(snap1.at("segment") == "seg_1");
    CHECK(snap1.at("waitingReview") == Json::array({"D1"}));
    CHECK(snap1.at("steps")[0].at("status") == "waiting_review");
    CHECK(snap1.at("steps")[1].at("status") == "succeeded");
    CHECK(snap1.at("steps")[2].at("status") == "pending");
    CHECK(d1Calls.load() == 1);
    CHECK(d2Calls.load() == 1);
    CHECK(d3Calls.load() == 0);

    // Segment 2: D1 and D2 are reused (pinned), only D3 executes.
    const Json seg2 = Json::parse(R"({
        "id": "batch-seg-2",
        "text": "月报",
        "contract": "sales@1",
        "segmented": true,
        "segment": "seg_2",
        "steps": [
            { "id": "D1", "memberId": "m1", "name": "分析师", "engine": "offline", "goal": "算金额", "acceptance": "a", "after": [], "reused": true, "result": "out:D1:contract" },
            { "id": "D2", "memberId": "m2", "name": "设计", "engine": "offline", "goal": "做封面", "acceptance": "a", "after": [], "reused": true, "result": "out:D2:contract" },
            { "id": "D3", "memberId": "m3", "name": "编辑", "engine": "offline", "goal": "汇总", "acceptance": "a", "after": ["D1", "D2"] }
        ]
    })");
    Batch batch2(seg2, factory);
    REQUIRE(batch2.Wait(5s));
    const auto snap2 = batch2.Snapshot();
    CHECK(snap2.at("stage") == "done");
    CHECK(snap2.at("steps")[0].at("reused") == true);
    CHECK(snap2.at("steps")[1].at("reused") == true);
    CHECK(snap2.at("steps")[2].at("status") == "succeeded");
    CHECK(d1Calls.load() == 1);
    CHECK(d2Calls.load() == 1);
    CHECK(d3Calls.load() == 1);

    // A verified wave contains only the work authorized for this segment.
    // D3 retains its approved order id, despite being the first row.
    Json verified = seg2;
    verified["verified"] = true;
    verified["steps"] = Json::array({seg2.at("steps").at(2)});
    auto& row = verified.at("steps").at(0);
    row["after"] = Json::array();
    row["evidence"] = {{"D1", R"({"amount":120})"}};
    row["nodeId"] = "node_3";
    row["attemptId"] = "attempt_3";
    row["artifactChannel"] = true;
    Batch batch3(verified, factory);
    REQUIRE(batch3.Wait(5s));
    const auto receipt = batch3.Snapshot().at("steps").at(0);
    CHECK(receipt.at("id") == "D3");
    CHECK(receipt.at("attemptId") == "attempt_3");
    CHECK(receipt.at("nodeId") == "node_3");
    CHECK(receipt.at("artifactBytes") == 15);
    Json read = {{"segment", "seg_2"}, {"nodeId", "node_3"}, {"attemptId", "attempt_3"}, {"offset", 0}};
    CHECK(batch3.ReadArtifact(read).at("content") == "out:D3:contract");
    for (const auto* key : {"segment", "nodeId", "attemptId"})
    {
        auto wrong = read;
        wrong[key] = "other";
        CHECK_THROWS_AS(batch3.ReadArtifact(wrong), std::invalid_argument);
    }
    read["offset"] = 15;
    CHECK_THROWS_AS(batch3.ReadArtifact(read), std::invalid_argument);
    row["reused"] = true;
    CHECK_THROWS_AS(Batch(verified, factory), std::invalid_argument);
    CHECK(d1Calls.load() == 1);
    CHECK(d2Calls.load() == 1);
    CHECK(d3Calls.load() == 2);
}
} // namespace
