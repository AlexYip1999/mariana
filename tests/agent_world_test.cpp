#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <chrono>
#include <deque>
#include <future>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "agent/orchestration/agent_world.h"

namespace
{
using namespace agent::orchestration;
using namespace std::chrono_literals;
namespace runtime = agent::runtime;

class Recorder final : public runtime::AgentExecutor
{
  public:
    runtime::RunOutcome RunTurn(const runtime::AgentProfile&, runtime::TurnWorkspace&, const std::string& input,
                                const runtime::RunContext& context) override
    {
        calls.push_back(input);
        if (on_call)
        {
            on_call(context.call.stop_token);
        }
        runtime::RunOutcome out;
        out.status = runtime::RunStatus::Completed;
        out.content = input;
        return out;
    }

    std::vector<std::string> calls;
    std::function<void(std::stop_token)> on_call;
};

std::unique_ptr<runtime::Agent> Make(const std::string& target, std::shared_ptr<Recorder> recorder)
{
    runtime::AgentDescriptor descriptor;
    descriptor.id.value = target;
    runtime::AgentProfile profile;
    profile.model = "offline";
    runtime::AgentDependencies dependencies;
    dependencies.executor = std::move(recorder);
    return std::make_unique<runtime::Agent>(std::move(descriptor), std::move(profile), std::move(dependencies));
}

struct Manual
{
    AgentWorld::Clock::time_point now{};
    std::shared_ptr<Recorder> recorder = std::make_shared<Recorder>();
    std::deque<AgentWorld::Job> jobs;
    AgentWorld world;

    explicit Manual(WorldLimits limits = WorldLimits())
        : world(
              [this](AgentWorld::Job job)
              {
                  jobs.push_back(std::move(job));
                  return true;
              },
              limits,
              [this]
              {
                  return now;
              })
    {
        REQUIRE(world.Bind("A", Make("A", recorder)));
        REQUIRE(world.Bind("B", Make("B", recorder)));
    }

    void Run()
    {
        REQUIRE_FALSE(jobs.empty());
        auto job = std::move(jobs.front());
        jobs.pop_front();
        job();
    }

    void Drain(std::size_t budget = 64)
    {
        for (int i = 0; i < 48 && !world.Idle(); ++i)
        {
            world.Pump(budget);
            if (!jobs.empty())
            {
                Run();
            }
        }
        REQUIRE(world.Idle());
        REQUIRE(jobs.empty());
    }
};

TEST_CASE("commands run FIFO per session and yield to a different ready session")
{
    WorldLimits limits;
    limits.max_in_flight = 1;
    limits.max_waiting_per_session = 2;
    Manual host(limits);
    auto& w = host.world;
    CHECK_FALSE(w.Bind("A", Make("A", host.recorder)));
    CHECK(w.Submit({"bad", "unknown", "?"}) == Admission::UnknownTarget);
    CHECK(w.Submit({"1", "A", "A1"}) == Admission::Accepted);
    CHECK(w.Submit({"1", "A", "A1"}) == Admission::Duplicate);
    CHECK(w.Submit({"1", "B", "A1"}) == Admission::Conflict);
    CHECK(w.Submit({"2", "A", "A2"}) == Admission::Accepted);
    CHECK(w.Submit({"full", "A", "A3"}) == Admission::Full);
    CHECK_FALSE(w.Lookup("full"));
    CHECK(w.Submit({"3", "B", "B1"}) == Admission::Accepted);
    host.Drain();
    const std::vector<std::string> expected{"A1", "B1", "A2"};
    CHECK(host.recorder->calls == expected);
    REQUIRE(w.Lookup("2")->turn);
    CHECK(w.Lookup("2")->turn->content == "A2");
    CHECK(w.Lookup("1")->turn->session_id == w.Lookup("2")->turn->session_id);
    CHECK(w.Lookup("1")->turn->run_id != w.Lookup("2")->turn->run_id);
    CHECK(w.Lookup("1")->turn->session_id != w.Lookup("3")->turn->session_id);
    CHECK(w.Submit({"2", "A", "A2"}) == Admission::Duplicate);
}

TEST_CASE("in-flight cancellation holds its lane until return and a late cancellation cannot rewrite a result")
{
    Manual host;
    auto& w = host.world;
    w.Submit({"1", "A", "old"});
    w.Submit({"2", "A", "next"});
    w.Submit({"3", "B", "other"});
    w.Pump();
    REQUIRE(host.jobs.size() == 2);
    CHECK(w.Cancel("1"));
    CHECK_FALSE(w.Cancel("1"));
    w.Pump();
    CHECK(w.Lookup("1")->status == CommandStatus::Running);
    CHECK(w.Lookup("2")->status == CommandStatus::Queued);
    host.Run();
    host.Run();
    CHECK_FALSE(w.Cancel("3"));
    host.Drain();
    CHECK(w.Lookup("1")->status == CommandStatus::Cancelled);
    CHECK(w.Lookup("2")->status == CommandStatus::Succeeded);
    CHECK(w.Lookup("3")->status == CommandStatus::Succeeded);
    CHECK(host.recorder->calls.size() == 2);
}

TEST_CASE("queueing and executor delay consume the deadline without making a model request")
{
    Manual host;
    auto& w = host.world;
    w.Submit({"1", "A", "held", 5ms});
    w.Submit({"2", "A", "behind", 5ms});
    w.Submit({"3", "A", "cancel"});
    w.Pump();
    CHECK(w.Cancel("3"));
    host.now += 6ms;
    w.Pump();
    CHECK(w.Lookup("2")->status == CommandStatus::Expired);
    CHECK(w.Lookup("3")->status == CommandStatus::Cancelled);
    host.Drain();
    CHECK(w.Lookup("1")->status == CommandStatus::Expired);
    CHECK(host.recorder->calls.empty());
}

TEST_CASE("a stalled or throwing subscriber does not replay successful recipients")
{
    Manual host;
    auto& w = host.world;
    int calls = 0;
    int attempts = 0;
    CHECK(w.Publish("empty", 0) == Admission::Accepted);
    w.Subscribe<int>(
        [&](int)
        {
            ++calls;
            return Reaction::Applied;
        });
    w.Subscribe<int>(
        [&](int)
        {
            return ++attempts == 1 ? Reaction::Retry : Reaction::Applied;
        });
    w.Subscribe<int>(
        [&](int) -> Reaction
        {
            w.Pump();
            return Reaction::Applied;
        });
    w.Subscribe<int>(
        [&](int)
        {
            ++calls;
            return Reaction::Applied;
        });
    CHECK(w.Publish("empty", 0) == Admission::Duplicate);
    CHECK(w.Publish("event", 1) == Admission::Accepted);
    CHECK(w.Publish("event", 2) == Admission::Conflict);
    w.Pump();
    REQUIRE(w.EventReport("event"));
    CHECK(w.EventReport("event")->pending == 1);
    CHECK(w.EventReport("event")->failed == 1);
    CHECK(w.Publish("event", 1) == Admission::Duplicate);
    host.Drain();
    CHECK(calls == 2);
    CHECK(attempts == 2);
    CHECK(w.EventReport("event")->applied == 3);
    CHECK(w.EventReport("empty")->applied == 0);
}

TEST_CASE("a one-item pump dispatches work before retrying an event blocked on a full queue")
{
    WorldLimits limits;
    limits.max_waiting_per_session = 1;
    limits.max_delivery_attempts = 2;
    Manual host(limits);
    auto& w = host.world;
    w.Submit({"first", "A", "one"});
    w.Subscribe<int>(
        [&](int)
        {
            return w.Submit({"next", "A", "two"}) == Admission::Accepted ? Reaction::Applied : Reaction::Retry;
        });
    w.Publish("e", 1);
    host.Drain(1);
    CHECK(w.EventReport("e")->applied == 1);
    CHECK(host.recorder->calls.size() == 2);
}

TEST_CASE("one-slot journals permit one successor and completion does not need event capacity")
{
    WorldLimits limits;
    limits.max_commands = 1;
    limits.max_events = 1;
    Manual host(limits);
    auto& w = host.world;
    int results = 0;
    int events = 0;
    w.Subscribe<int>(
        [&](int n)
        {
            ++events;
            if (n == 1)
            {
                CHECK(w.Publish("second", 2) == Admission::Accepted);
            }
            return Reaction::Applied;
        });
    w.Subscribe<CommandResult>(
        [&](const auto& result)
        {
            CHECK(w.Lookup(result.id)->status == CommandStatus::Succeeded);
            ++results;
            if (result.id == "1")
            {
                CHECK(w.Submit({"2", "B", "two"}) == Admission::Accepted);
            }
            return Reaction::Applied;
        });
    w.Submit({"1", "A", "one"});
    w.Pump();
    CHECK(w.Publish("first", 1) == Admission::Accepted);
    CHECK(w.Publish("full", 3) == Admission::Full);
    CHECK(w.Submit({"full", "B", "two"}) == Admission::Full);
    host.Run();
    host.Drain();
    CHECK(events == 2);
    CHECK(results == 2);
    CHECK(w.ResultReport("2")->applied == 1);
}

TEST_CASE("executor saturation, failure and shutdown leave a terminal result")
{
    int posts = 0;
    AgentWorld w(
        [&](AgentWorld::Job) -> bool
        {
            if (++posts == 1)
            {
                return false;
            }
            throw std::runtime_error("closed");
        });
    w.Bind("A", Make("A", std::make_shared<Recorder>()));
    w.Submit({"1", "A", "one"});
    w.Pump();
    CHECK(w.Lookup("1")->status == CommandStatus::Queued);
    w.Pump();
    CHECK(w.Lookup("1")->status == CommandStatus::Failed);
    w.Submit({"2", "A", "two"});
    w.Close();
    CHECK(w.Lookup("2")->status == CommandStatus::Cancelled);
    CHECK(w.Submit({"3", "A", "three"}) == Admission::Closed);
    CHECK(w.Publish("late", 3) == Admission::Closed);
    w.Pump();
    CHECK(w.Idle());
}

TEST_CASE("a reentrant close during handoff cannot remove the running queue head twice")
{
    AgentWorld* owner = nullptr;
    AgentWorld w(
        [&](AgentWorld::Job)
        {
            owner->Close();
            return false;
        });
    owner = &w;
    w.Bind("A", Make("A", std::make_shared<Recorder>()));
    w.Submit({"1", "A", "one"});
    w.Submit({"2", "A", "two"});
    w.Pump();
    w.Pump();
    CHECK(w.Idle());
    CHECK(w.Lookup("1")->status == CommandStatus::Cancelled);
    CHECK(w.Lookup("2")->status == CommandStatus::Cancelled);
}

TEST_CASE("sibling reactions share a bounded causal chain even with fresh IDs")
{
    WorldLimits limits;
    limits.max_descendants = 3;
    Manual host(limits);
    auto& w = host.world;
    int accepted = 0;
    int rejected = 0;
    const auto spawn = [&](int n)
    {
        const auto status = w.Publish("child-" + std::to_string(accepted), n + 1);
        if (status == Admission::Accepted)
        {
            ++accepted;
        }
        if (status == Admission::BudgetExceeded)
        {
            ++rejected;
        }
        return Reaction::Applied;
    };
    w.Subscribe<int>(spawn);
    w.Subscribe<int>(spawn);
    w.Publish("root", 0);
    w.Pump();
    CHECK(accepted == 2);
    host.Drain();
    CHECK(accepted == 3);
    CHECK(rejected == 5);
}

TEST_CASE("an actual worker receives the stop token and completion runs on the owner")
{
    Manual host;
    std::promise<void> started;
    std::promise<void> release;
    auto permit = release.get_future();
    bool saw_stop = false;
    host.recorder->on_call = [&](std::stop_token token)
    {
        started.set_value();
        permit.wait_for(3s);
        saw_stop = token.stop_requested();
    };
    std::thread::id observer;
    host.world.Subscribe<CommandResult>(
        [&](const auto&)
        {
            observer = std::this_thread::get_id();
            return Reaction::Applied;
        });
    host.world.Submit({"1", "A", "one"});
    host.world.Pump();
    REQUIRE(host.jobs.size() == 1);
    std::jthread worker(std::move(host.jobs.front()));
    host.jobs.pop_front();
    CHECK(started.get_future().wait_for(3s) == std::future_status::ready);
    host.world.Close();
    CHECK_FALSE(host.world.Idle());
    release.set_value();
    worker.join();
    host.Drain();
    CHECK(saw_stop);
    CHECK(observer == std::this_thread::get_id());
    CHECK(host.world.Lookup("1")->status == CommandStatus::Cancelled);
}

TEST_CASE("a job held past world destruction does not enter the runtime")
{
    AgentWorld::Job held;
    auto recorder = std::make_shared<Recorder>();
    {
        AgentWorld world(
            [&](AgentWorld::Job job)
            {
                held = std::move(job);
                return true;
            });
        world.Bind("A", Make("A", recorder));
        world.Submit({"1", "A", "one"});
        world.Pump();
    }
    REQUIRE(held);
    held();
    CHECK(recorder->calls.empty());
}

TEST_CASE("subject lifetime invalidates queued, handed off and completed work across generations")
{
    Manual host;
    auto& world = host.world;
    auto& entities = world.Entities();
    const auto old = entities.Create("qa");
    const Command command{"check", "A", "verify"};
    CHECK(world.Submit(command, old) == Admission::Accepted);
    CHECK(world.Submit(command, old) == Admission::Duplicate);
    CHECK(world.Submit(command) == Admission::Conflict);
    bool executed = false;
    SUBCASE("still queued") {}
    SUBCASE("handed to host but not started")
    {
        world.Pump();
    }
    SUBCASE("returned but not settled")
    {
        world.Pump();
        host.Run();
        executed = true;
    }
    REQUIRE(entities.Destroy(old));
    const auto replacement = entities.Create("qa");
    CHECK(world.Submit(command, old) == Admission::Invalid);
    CHECK(world.Submit(command, replacement) == Admission::Conflict);
    host.Drain();
    CHECK(host.recorder->calls.size() == (executed ? 1u : 0u));
    CHECK(world.Lookup("check")->status == CommandStatus::Superseded);
    CHECK(world.Lookup("check")->subject == old);
    CHECK(world.Submit({"fresh", "A", "verify"}, replacement) == Admission::Accepted);
    host.Drain();
    CHECK(world.Lookup("fresh")->status == CommandStatus::Succeeded);
}

TEST_CASE("removing a subscription between batches retires its retries and releases captures")
{
    Manual host;
    Manual other;
    auto& w = host.world;
    auto resource = std::make_shared<int>(0);
    std::weak_ptr<int> observed = resource;
    const auto old = w.Subscribe<int>(
        [resource](int)
        {
            ++*resource;
            return Reaction::Retry;
        });
    resource.reset();
    w.Publish("first", 1);
    w.Pump();
    REQUIRE_FALSE(observed.expired());
    CHECK(*observed.lock() == 1);
    CHECK_FALSE(other.world.Unsubscribe(old));
    REQUIRE(w.Unsubscribe(old));
    CHECK(observed.expired());
    CHECK_FALSE(w.Unsubscribe(old));
    int calls = 0;
    w.Subscribe<int>(
        [&](int)
        {
            ++calls;
            return Reaction::Applied;
        });
    w.Publish("second", 2);
    host.Drain();
    CHECK(calls == 1);
    CHECK(w.EventReport("first")->failed == 1);
    CHECK(w.EventReport("first")->pending == 0);
}

} // namespace
