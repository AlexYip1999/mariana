#include <doctest/doctest.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>

#include "../source/hosts/organization/src/dynamic_team.h"

namespace
{
using namespace agent::hosts::organization;
using namespace agent::orchestration;
using namespace std::chrono_literals;
using Json = nlohmann::json;

class Script final : public AgentEndpoint
{
  public:
    using Handler = std::function<std::string(const std::string&, const Json&, const EndpointRequest&)>;

    Script(std::string name, Handler handler)
        : m_name(std::move(name))
        , m_handler(std::move(handler))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        return {EndpointStatus::Succeeded, m_handler(m_name, Json::parse(request.input), request), {}, {}};
    }

  private:
    std::string m_name;
    Handler m_handler;
};

Delegate Member(std::string id, std::vector<Delegate> roster = std::vector<Delegate>(), bool autonomous = true)
{
    Delegate node;
    node.name = id;
    node.id = std::move(id);
    node.context = "sensitive";
    node.engine = "codex";
    node.skills = {"editing"};
    node.autonomous = autonomous && !roster.empty();
    node.children = std::move(roster);
    return node;
}

struct ProgressLog
{
    std::mutex lock;
    std::vector<Json> events;
    bool addressed = true;

    Progress Observer()
    {
        return [this](const std::string& id, const std::string& target, const Json& event)
        {
            std::lock_guard guard(lock);
            addressed &= id == "work" && target == "lead";
            events.push_back(event);
        };
    }

    std::size_t Position(const std::string& kind, const std::string& agent, int attempt = 0)
    {
        std::lock_guard guard(lock);
        const auto found = std::find_if(events.begin(), events.end(),
                                        [&](const auto& event)
                                        {
                                            return event.at("kind") == kind && event.at("agentId") == agent &&
                                                   event.value("attempt", 0) == attempt;
                                        });
        return static_cast<std::size_t>(found - events.begin());
    }
};

MemberOptions::Endpoint Team(const Delegate& root, Script::Handler handler, const Progress& progress = Progress())
{
    const auto factory = [handler](const std::string& id)
    {
        return std::make_unique<Script>(id, handler);
    };
    return MakeDynamicTeam(factory("lead"), root, "prepare", factory, progress);
}

EndpointRequest Request()
{
    return {"work", "lead", R"({"artifact":"compose","private":"sensitive","evidence":"source"})", 8s, {}};
}

constexpr auto approve = R"({"decision":"accept"})";
constexpr auto single = R"({"jobs":[{"member":1,"goal":"draft","after":[]}]})";
constexpr auto pair = R"({"jobs":[{"member":1,"goal":"draft","after":[]},{"member":2,"goal":"art","after":[]}]})";
constexpr auto revise = R"({"decision":"revise","member":1,"feedback":"add sources"})";

TEST_CASE("dynamic team plans parallel then serial work and replays only a correction's dependent closure")
{
    ProgressLog progress;
    std::map<std::string, std::vector<Json>> history;
    std::mutex lock;
    std::condition_variable overlap;
    bool simultaneous = true;
    auto group = Member("", {Member("A"), Member("B"), Member("C"), Member("D")});
    auto team = Team(
        group,
        [&](const std::string& id, const Json& input, const EndpointRequest&) -> std::string
        {
            std::unique_lock guard(lock);
            auto& log = history[id];
            log.push_back(input);
            if (id == "plan:")
            {
                // Index order deliberately differs from the order of dispatch.
                return R"({"jobs":[{"member":2,"goal":"proofread","after":[]},{"member":1,"goal":"build","after":[]},
                {"member":3,"goal":"test","after":[1]},{"member":4,"goal":"publish","after":[2,3]}]})";
            }
            if (id == "review:")
            {
                return log.size() == 1 ? revise : approve;
            }
            if (log.size() == 1 && (id == "A" || id == "B"))
            {
                overlap.notify_all();
                if (!overlap.wait_for(guard, 2s,
                                      [&]
                                      {
                                          return !history["A"].empty() && !history["B"].empty();
                                      }))
                {
                    simultaneous = false;
                }
            }
            return "output_" + id + std::to_string(log.size());
        },
        progress.Observer());
    const auto result = team->Execute(Request());
    REQUIRE(result.status == EndpointStatus::Succeeded);
    CHECK(simultaneous);
    const auto& events = progress.events;
    REQUIRE(progress.addressed);
    REQUIRE(events.size() == 27);
    CHECK(progress.Position("planning", "") == 0);
    CHECK(progress.Position("assigned", "D", 1) == 4);
    CHECK(events[4].at("after") == Json::array({"B", "C"}));
    CHECK(events[4].at("goal") == "publish");
    CHECK(progress.Position("started", "A", 1) < progress.Position("reported", "B", 1));
    CHECK(progress.Position("started", "B", 1) < progress.Position("reported", "A", 1));
    CHECK(progress.Position("reported", "A", 1) < progress.Position("started", "C", 1));
    CHECK(progress.Position("reported", "D", 1) < progress.Position("reviewing", "", 1));
    CHECK(progress.Position("reviewing", "", 1) < progress.Position("returned", "A", 1));
    CHECK(events.at(progress.Position("returned", "A", 1)).at("feedback") == "add sources");
    CHECK(progress.Position("returned", "A", 1) < progress.Position("assigned", "A", 2));
    CHECK(progress.Position("assigned", "D", 2) < progress.Position("started", "A", 2));
    CHECK(progress.Position("assigned", "B", 2) == events.size());
    CHECK(progress.Position("reported", "C", 2) < progress.Position("started", "D", 2));
    CHECK(progress.Position("reported", "D", 2) < progress.Position("reviewing", "", 2));
    CHECK(progress.Position("reviewing", "", 2) < progress.Position("accepted", "", 2));
    CHECK(progress.Position("accepted", "", 2) < progress.Position("synthesizing", ""));
    CHECK(events.back().at("kind") == "synthesizing");
    const auto publicLog = Json(events).dump();
    CHECK(publicLog.find("output_") == std::string::npos);
    CHECK(publicLog.find("sensitive") == std::string::npos);
    CHECK(publicLog.find("compose") == std::string::npos);
    CHECK(result.delegated == std::vector<std::string>{"A", "B", "C", "D"});
    CHECK(result.coordination.find("output_") == std::string::npos);
    const auto jobs = Json::parse(result.coordination).at("decisions")[0].at("jobs");
    CHECK(jobs == Json::parse(R"([{"agentId":"B","goal":"proofread","after":[],"attempts":1},)"
                              R"({"agentId":"A","goal":"build","after":[],"attempts":2,"feedback":"add sources"},)"
                              R"({"agentId":"C","goal":"test","after":["A"],"attempts":2},)"
                              R"({"agentId":"D","goal":"publish","after":["B","C"],"attempts":2}])"));
    REQUIRE(history.at("A").size() == 2);
    CHECK(history.at("A")[1].at("feedback") == "add sources");
    CHECK(history.at("A")[1].at("previousReport") == "output_A1");
    CHECK(history.at("B").size() == 1);
    CHECK_FALSE(history.at("B")[0].contains("dependencies"));
    CHECK(history.at("C").at(1).at("dependencies") == Json::parse(R"([{"name":"A","report":"output_A2"}])"));
    CHECK_FALSE(history.at("C").at(1).contains("feedback"));
    CHECK(history.at("D").at(1).at("dependencies") ==
          Json::parse(R"([{"name":"B","report":"output_B1"},{"name":"C","report":"output_C2"}])"));
    CHECK(history.at("review:").at(1).at("previous").at("feedback") == "add sources");
    CHECK(history.at("plan:").at(0).at("task").at("goal") == "prepare");
    CHECK(history.at("plan:").at(0).at("members")[0].at("skills") == Json::array({"editing"}));
    const auto& summaries = history.at("lead").at(0).at("reports");
    REQUIRE(summaries.size() == 4);
    CHECK(summaries.at(0).at("attempts") == 1);
    CHECK(summaries.at(1).at("attempts") == 2);
    CHECK(summaries.at(1).at("reviewed") == true);
    CHECK(summaries.at(1).at("report") == "output_A2");
    CHECK(summaries.at(3).at("goal") == "publish");
    CHECK(summaries.at(3).at("after") == Json::array({"B", "C"}));
    CHECK(summaries.dump().find("output_A1") == std::string::npos);
    CHECK(result.content == "output_lead1");
    for (const auto& [id, messages] : history)
    {
        if (id != "lead")
        {
            CHECK(Json(messages).dump().find("sensitive") == std::string::npos);
        }
    }
}

TEST_CASE("dynamic team excludes skipped workers and reuses descendants when a supervisor must revise")
{
    auto group = Member("", {Member("editor", {Member("reviewer"), Member("unused")}), Member("spare")});
    std::vector<std::string> sequence;
    std::vector<Json> drafts;
    auto team = Team(group,
                     [&](const std::string& id, const Json& input, const EndpointRequest&) -> std::string
                     {
                         sequence.push_back(id);
                         if (id.starts_with("plan:"))
                         {
                             return single;
                         }
                         if (id == "review:" && !input.contains("previous"))
                         {
                             return revise;
                         }
                         if (id.starts_with("review:"))
                         {
                             return approve;
                         }
                         if (id == "editor")
                         {
                             drafts.push_back(input);
                         }
                         return id + "-output";
                     });
    auto result = team->Execute(Request());
    REQUIRE(result.status == EndpointStatus::Succeeded);
    CHECK(sequence == std::vector<std::string>{"plan:", "plan:editor", "reviewer", "review:editor", "editor",
                                               "review:", "editor", "review:", "lead"});
    CHECK(result.delegated == std::vector<std::string>{"reviewer", "editor"});
    CHECK(drafts.at(0).at("reports") == drafts.at(1).at("reports"));
    CHECK(drafts.at(1).at("previousReport") == "editor-output");
    const auto decisions = Json::parse(result.coordination).at("decisions");
    REQUIRE(decisions.size() == 2);
    CHECK(decisions[0].at("owner") == "");
    CHECK(decisions[1].at("owner") == "editor");
    CHECK(decisions[1].at("jobs")[0].at("attempts") == 1);
}

TEST_CASE("a fixed supervisor still activates every direct child when a nested supervisor chooses self execution")
{
    const auto group = Member("", {Member("nested", {Member("unused")}), Member("peer")}, false);
    std::vector<std::string> sequence;
    auto team = Team(group,
                     [&](const std::string& id, const Json&, const EndpointRequest&) -> std::string
                     {
                         sequence.push_back(id);
                         return id == "plan:nested" ? R"({"jobs":[]})" : "done";
                     });
    const auto result = team->Execute(Request());
    REQUIRE(result.status == EndpointStatus::Succeeded);
    CHECK(sequence == std::vector<std::string>{"plan:nested", "nested", "peer", "lead"});
    CHECK(result.delegated == std::vector<std::string>{"nested", "peer"});
    CHECK(Json::parse(result.coordination) == Json::parse(R"({"decisions":[{"owner":"nested","jobs":[]}]})"));
}

TEST_CASE("concurrent nested supervisors share a four-worker budget")
{
    auto manager = Member("manager", {Member("E"), Member("F"), Member("G"), Member("H")});
    auto group = Member("", {std::move(manager), Member("B"), Member("C"), Member("D")});
    std::mutex lock;
    std::condition_variable overlap;
    int active = 0;
    int peak = 0;
    auto team =
        Team(group,
             [&](const std::string& id, const Json&, const EndpointRequest&) -> std::string
             {
                 if (id.starts_with("plan:"))
                 {
                     return R"({"jobs":[{"member":1,"goal":"first","after":[]},{"member":2,"goal":"second","after":[]},
                    {"member":3,"goal":"third","after":[]},{"member":4,"goal":"fourth","after":[]}]})";
                 }
                 if (id.starts_with("review:"))
                 {
                     return approve;
                 }
                 if (id.size() == 1)
                 {
                     std::unique_lock guard(lock);
                     peak = std::max(peak, ++active);
                     overlap.notify_all();
                     overlap.wait_for(guard, 2s,
                                      [&]
                                      {
                                          return peak >= 4;
                                      });
                     --active;
                 }
                 return "complete";
             });
    const auto result = team->Execute(Request());
    REQUIRE(result.status == EndpointStatus::Succeeded);
    CHECK(result.delegated == std::vector<std::string>{"E", "F", "G", "H", "manager", "B", "C", "D"});
    CHECK(peak == 4);
    CHECK(active == 0);
}

TEST_CASE("each invocation selects afresh and a self-handled order carries no stale reports")
{
    auto group = Member("", {Member("writer")});
    std::vector<std::string> calls;
    bool self = false;
    Json delivered;
    auto team = Team(group,
                     [&](const std::string& id, const Json& input, const EndpointRequest&) -> std::string
                     {
                         calls.push_back(id);
                         if (id == "plan:")
                         {
                             return self ? R"({"jobs":[]})" : single;
                         }
                         if (id == "review:")
                         {
                             return approve;
                         }
                         if (id == "lead")
                         {
                             delivered = input;
                         }
                         return "complete";
                     });
    auto result = team->Execute(Request());
    REQUIRE(result.status == EndpointStatus::Succeeded);
    CHECK(result.delegated == std::vector<std::string>{"writer"});
    CHECK(delivered.contains("reports"));
    calls.clear();
    self = true;
    result = team->Execute(Request());
    CHECK(result.status == EndpointStatus::Succeeded);
    CHECK(result.delegated.empty());
    CHECK_FALSE(delivered.contains("reports"));
    CHECK(calls == std::vector<std::string>{"plan:", "lead"});
    CHECK(Json::parse(result.coordination) == Json::parse(R"({"decisions":[{"owner":"","jobs":[]}]})"));
}

TEST_CASE("dynamic team stops before synthesis when plans, reports or reviews fail")
{
    const auto group = Member("", {Member("writer")});
    std::string plan = single;
    std::string report = "data";
    std::string review = approve;
    std::string code;
    SUBCASE("invalid plan")
    {
        plan = R"({"jobs":[{"member":2,"goal":"invalid","after":[]}]})";
        code = "assignment_invalid";
    }
    SUBCASE("invalid report")
    {
        report = " ";
        code = "dispatch_report";
    }
    SUBCASE("invalid review")
    {
        review = R"({"decision":"other"})";
        code = "review_invalid";
    }
    SUBCASE("second revision refused")
    {
        review = revise;
        code = "rework_limit";
    }
    int attempts = 0;
    bool released = false;
    ProgressLog progress;
    auto team = Team(
        group,
        [&](const std::string& id, const Json&, const EndpointRequest&)
        {
            if (id == "plan:")
            {
                return plan;
            }
            if (id == "review:")
            {
                return review;
            }
            if (id == "lead")
            {
                released = true;
            }
            ++attempts;
            return report;
        },
        progress.Observer());
    const auto result = team->Execute(Request());
    CHECK(result.status == EndpointStatus::Failed);
    CHECK(result.error == "ACP: " + code);
    CHECK(result.coordination.empty());
    CHECK(result.delegated.empty());
    CHECK(result.content.empty());
    CHECK_FALSE(released);
    CHECK(attempts == (code == "assignment_invalid" ? 0 : code == "rework_limit" ? 2 : 1));
    if (code == "rework_limit")
    {
        const auto declined = progress.Position("returned", "writer", 2);
        REQUIRE(declined < progress.events.size());
        CHECK(progress.events.at(declined).at("feedback") == "add sources");
        CHECK(declined < progress.Position("failed", ""));
        CHECK(progress.Position("assigned", "writer", 3) == progress.events.size());
    }
}

TEST_CASE("dynamic team propagates cancellation, failure and expiration to outstanding peers")
{
    ProgressLog progress;
    auto group = Member("", {Member("writer"), Member("editor")});
    bool cancel = false;
    bool expired = false;
    SUBCASE("failed sibling") {}
    SUBCASE("cancelled by caller")
    {
        cancel = true;
    }
    SUBCASE("expired before planning")
    {
        expired = true;
    }
    std::stop_source stop;
    std::atomic_int calls = 0;
    std::atomic_bool peerStopped = false;
    std::mutex lock;
    std::condition_variable started;
    bool waiting = false;
    auto team = Team(
        group,
        [&](const std::string& id, const Json&, const EndpointRequest& request) -> std::string
        {
            ++calls;
            if (id == "plan:")
            {
                return pair;
            }
            if (id == "writer")
            {
                {
                    std::lock_guard guard(lock);
                    waiting = true;
                    started.notify_all();
                }
                const auto deadline = std::chrono::steady_clock::now() + 2s;
                while (!request.stop.stop_requested() && std::chrono::steady_clock::now() < deadline)
                {
                    std::this_thread::sleep_for(1ms);
                }
                peerStopped = request.stop.stop_requested();
                return "late";
            }
            std::unique_lock guard(lock);
            started.wait_for(guard, 2s,
                             [&]
                             {
                                 return waiting;
                             });
            if (cancel)
            {
                stop.request_stop();
            }
            return "";
        },
        progress.Observer());
    auto request = Request();
    request.stop = stop.get_token();
    if (expired)
    {
        request.timeout = 0ms;
    }
    const auto result = team->Execute(request);
    CHECK(result.status == (expired  ? EndpointStatus::Expired
                            : cancel ? EndpointStatus::Cancelled
                                     : EndpointStatus::Failed));
    CHECK(calls.load() == (expired ? 0 : 3));
    CHECK(peerStopped.load() == !expired);
    REQUIRE_FALSE(progress.events.empty());
    CHECK(progress.events.back().at("kind") == (cancel ? "cancelled" : "failed"));
    CHECK(progress.events.back().at("agentId") == "");
    if (!expired)
    {
        CHECK(progress.Position("cancelled", "writer", 1) < progress.events.size());
        CHECK(progress.Position(cancel ? "cancelled" : "failed", "editor", 1) < progress.events.size());
        CHECK(progress.Position("reported", "writer", 1) == progress.events.size());
    }
    CHECK(result.content.empty());
    CHECK(result.coordination.empty());
    CHECK(result.delegated.empty());
}

TEST_CASE("fixed teams report the actual nested sequence and ignore progress observer failures")
{
    MemberOptions options;
    options.children = {Member("branch", {Member("leaf")}, false), Member("peer")};
    const auto factory = [](const std::string& id)
    {
        return std::make_unique<Script>(id,
                                        [](const auto&, const Json&, const EndpointRequest&)
                                        {
                                            return "private";
                                        });
    };
    ProgressLog progress;
    const auto observer = progress.Observer();
    auto team = options.Wrap(factory("lead"), "", factory,
                             [&](const std::string& cmd, const std::string& target, const Json& event)
                             {
                                 observer(cmd, target, event);
                                 throw std::runtime_error("detached observer");
                             });
    const auto result = team->Execute(Request());
    REQUIRE(result.status == EndpointStatus::Succeeded);
    CHECK(result.delegated == std::vector<std::string>{"leaf", "branch", "peer"});
    REQUIRE(progress.addressed);
    REQUIRE(progress.events.size() == 11);
    CHECK(progress.Position("assigned", "branch", 1) == 0);
    CHECK(progress.Position("assigned", "peer", 1) == 1);
    CHECK(progress.Position("started", "branch", 1) == 2);
    CHECK(progress.Position("assigned", "leaf", 1) == 3);
    CHECK(progress.Position("reported", "leaf", 1) == 5);
    CHECK(progress.Position("synthesizing", "branch") == 6);
    CHECK(progress.Position("reported", "branch", 1) == 7);
    CHECK(progress.Position("started", "peer", 1) == 8);
    CHECK(progress.Position("synthesizing", "") == 10);
    CHECK(Json(progress.events).dump().find("private") == std::string::npos);
}
} // namespace
