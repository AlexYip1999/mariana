#include <doctest/doctest.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "agent/hosts/reference/world_host.h"

namespace
{
using namespace agent::orchestration;
using agent::hosts::reference::WorldHost;
using namespace std::chrono_literals;

struct RunningHost
{
    std::unique_ptr<AgentWorld> world;
    std::thread::id owner;
    WorldHost host;

    explicit RunningHost(WorldLimits limits = WorldLimits())
        : host(
              [this, limits](AgentWorld::Post post) -> AgentWorld&
              {
                  owner = std::this_thread::get_id();
                  world = std::make_unique<AgentWorld>(std::move(post), limits);
                  return *world;
              })
    {}
};

class Echo final : public AgentEndpoint
{
  public:
    using Action = std::function<void(const EndpointRequest&)>;

    explicit Echo(Action run)
        : m_run(std::move(run))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        m_run(request);
        return {EndpointStatus::Succeeded, request.input, {}, {}};
    }

  private:
    Action m_run;
};

TEST_CASE("the host delivers results on its owner while the input thread is blocked")
{
    const auto input = std::this_thread::get_id();
    std::thread::id invoked;
    std::thread::id worker;
    std::promise<std::thread::id> delivered;
    auto receipt = delivered.get_future();
    RunningHost session;
    session.host.Invoke(
        [&](AgentWorld& world)
        {
            invoked = std::this_thread::get_id();
            world.BindEndpoint("qa", std::make_unique<Echo>(
                                         [&](const EndpointRequest&)
                                         {
                                             worker = std::this_thread::get_id();
                                         }));
            world.Subscribe<CommandResult>(
                [&](const CommandResult& result)
                {
                    if (result.status == CommandStatus::Succeeded && result.Content() == "check")
                    {
                        delivered.set_value(std::this_thread::get_id());
                    }
                    return Reaction::Applied;
                });
            world.Submit({"verify", "qa", "check"});
        });
    // 此处不能靠 Invoke 或 WaitIdle 触发下一次推进。
    REQUIRE(receipt.wait_for(3s) == std::future_status::ready);
    CHECK(receipt.get() == session.owner);
    CHECK(invoked == session.owner);
    CHECK(input != session.owner);
    CHECK(worker != input);
    CHECK(worker != session.owner);
}

TEST_CASE("a full lane does not block status checks or starve another lane")
{
    std::promise<void> started;
    std::promise<void> release;
    auto gate = release.get_future();
    std::vector<std::string> sequence;
    WorldLimits limits;
    limits.max_in_flight = 1;
    limits.max_waiting_per_session = 1;
    RunningHost session(limits);
    auto execute = [&](const EndpointRequest& request)
    {
        if (request.id == "a1")
        {
            started.set_value();
            gate.wait_for(5s);
        }
    };
    session.host.Invoke(
        [&](AgentWorld& world)
        {
            world.BindEndpoint("a", std::make_unique<Echo>(execute));
            world.BindEndpoint("b", std::make_unique<Echo>(execute));
            world.Subscribe<CommandResult>(
                [&](const CommandResult& result)
                {
                    sequence.push_back(result.id);
                    return Reaction::Applied;
                });
            world.Submit({"a1", "a", "task"});
        });
    REQUIRE(started.get_future().wait_for(3s) == std::future_status::ready);
    CHECK_FALSE(session.host.WaitIdle(5ms));
    Admission overflow = Admission::Invalid;
    bool busy = false;
    session.host.Invoke(
        [&](AgentWorld& world)
        {
            world.Submit({"a2", "a", "task"});
            overflow = world.Submit({"a3", "a", "task"});
            world.Submit({"b1", "b", "task"});
            busy = world.Lookup("a1").value().status == CommandStatus::Running && !world.Lookup("a3");
        });
    release.set_value();
    CHECK(busy);
    CHECK(overflow == Admission::Full);
    REQUIRE(session.host.WaitIdle(3s));
    const std::vector<std::string> expected{"a1", "b1", "a2"};
    CHECK(sequence == expected);
}

TEST_CASE("the bounded worker queue retries a burst without duplicating or reordering commands")
{
    constexpr int lanes = 24;
    constexpr int turns = 8;
    std::promise<void> release;
    const auto gate = release.get_future().share();
    std::promise<void> saturated;
    std::atomic<int> calls{0};
    std::map<std::string, std::vector<std::string>> received;
    WorldLimits limits;
    limits.max_in_flight = lanes;
    RunningHost session(limits);
    const auto execute = [&](const EndpointRequest&)
    {
        if (++calls == 4)
        {
            saturated.set_value();
        }
        gate.wait_for(5s);
    };
    session.host.Invoke(
        [&](AgentWorld& world)
        {
            world.Subscribe<CommandResult>(
                [&](const CommandResult& result)
                {
                    received[result.target].push_back(result.Content());
                    return Reaction::Applied;
                });
            for (int i = 0; i < lanes; ++i)
            {
                const auto lane = std::to_string(i);
                world.BindEndpoint(lane, std::make_unique<Echo>(execute));
                for (int j = 0; j < turns; ++j)
                {
                    const auto turn = std::to_string(j);
                    world.Submit({lane + "/" + turn, lane, turn});
                }
            }
        });
    REQUIRE(saturated.get_future().wait_for(3s) == std::future_status::ready);
    int queued = 0;
    session.host.Invoke(
        [&](AgentWorld& world)
        {
            for (int i = 0; i < lanes; ++i)
            {
                if (world.Lookup(std::to_string(i) + "/0").value().status == CommandStatus::Queued)
                {
                    ++queued;
                }
            }
        });
    CHECK(calls.load() == 4);
    CHECK(queued > 0);
    release.set_value();
    REQUIRE(session.host.WaitIdle(5s));
    CHECK(calls.load() == lanes * turns);
    REQUIRE(received.size() == lanes);
    for (const auto& [lane, replies] : received)
    {
        CAPTURE(lane);
        REQUIRE(replies.size() == turns);
        for (int i = 0; i < turns; ++i)
        {
            CHECK(replies[i] == std::to_string(i));
        }
    }
}

TEST_CASE("destroying the driver cancels the active job and settles waiting jobs before returning")
{
    std::promise<void> started;
    std::vector<CommandStatus> terminal;
    bool stopped = false;
    int calls = 0;
    {
        RunningHost session;
        auto execute = [&](const EndpointRequest& request)
        {
            ++calls;
            started.set_value();
            std::mutex mutex;
            std::condition_variable_any wake;
            std::unique_lock lock(mutex);
            wake.wait_for(lock, request.stop, 3s,
                          []
                          {
                              return false;
                          });
            stopped = request.stop.stop_requested();
        };
        session.host.Invoke(
            [&](AgentWorld& world)
            {
                world.BindEndpoint("qa", std::make_unique<Echo>(execute));
                world.Subscribe<CommandResult>(
                    [&](const CommandResult& result)
                    {
                        terminal.push_back(result.status);
                        return Reaction::Applied;
                    });
                world.Submit({"active", "qa", "task"});
                world.Submit({"waiting", "qa", "task"});
            });
        REQUIRE(started.get_future().wait_for(3s) == std::future_status::ready);
    }
    CHECK(stopped);
    CHECK(calls == 1);
    const std::vector<CommandStatus> expected{CommandStatus::Cancelled, CommandStatus::Cancelled};
    CHECK(terminal == expected);
}

TEST_CASE("startup and foreground action failures propagate and a host rejects waiting on itself")
{
    const auto invalid = []
    {
        WorldHost host(
            [](AgentWorld::Post) -> AgentWorld&
            {
                throw std::invalid_argument("setup failed");
            });
    };
    CHECK_THROWS_AS(invalid(), std::invalid_argument);
    std::promise<bool> guard;
    auto checked = guard.get_future();
    RunningHost session;
    const auto fail = [](AgentWorld&)
    {
        throw std::runtime_error("action failed");
    };
    CHECK_THROWS_AS(session.host.Invoke(fail), std::runtime_error);
    const auto nested = [&](AgentWorld&)
    {
        session.host.WaitIdle(1ms);
    };
    CHECK_THROWS_AS(session.host.Invoke(nested), std::logic_error);
    const auto recurse = [&](const EndpointRequest&)
    {
        try
        {
            session.host.WaitIdle(1ms);
            guard.set_value(false);
        }
        catch (const std::logic_error&)
        {
            guard.set_value(true);
        }
    };
    session.host.Invoke(
        [&](AgentWorld& world)
        {
            world.BindEndpoint("qa", std::make_unique<Echo>(recurse));
            world.Submit({"recursive", "qa", "task"});
        });
    REQUIRE(checked.wait_for(3s) == std::future_status::ready);
    CHECK(checked.get());
    CHECK(session.host.WaitIdle(3s));
}

} // namespace
