#include "agent/hosts/reference/world_host.h"

#include <condition_variable>
#include <deque>
#include <future>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>
#include <vector>

namespace agent::hosts::reference
{
using namespace std::chrono_literals;

struct WorldHost::State
{
    using Request = std::packaged_task<void(World&)>;
    static constexpr std::size_t WorkerCount = 4;
    inline static thread_local State* current = nullptr;

    std::mutex mutex;
    std::condition_variable_any ready;
    std::condition_variable_any available;
    std::condition_variable quiet;
    std::size_t idleCount = 0;
    std::deque<World::Job> jobs;
    std::deque<Request> requests;
    bool completed = false;
    // 逆序析构。先等宿主完成关闭，再让工作线程退出。
    std::vector<std::jthread> workers;
    std::jthread owner;

    void Work(std::stop_token stop)
    {
        current = this;
        for (;;)
        {
            std::unique_lock lock(mutex);
            if (!available.wait(lock, stop,
                                [this]
                                {
                                    return !jobs.empty();
                                }))
            {
                return;
            }
            auto job = std::move(jobs.front());
            jobs.pop_front();
            lock.unlock();
            job();
            lock.lock();
            completed = true;
            lock.unlock();
            ready.notify_one();
        }
    }

    bool Post(World::Job job)
    {
        std::lock_guard lock(mutex);
        if (jobs.size() >= WorkerCount)
        {
            return false;
        }
        jobs.push_back(std::move(job));
        available.notify_one();
        return true;
    }

    // 没有运行中的任务时无需轮询。运行期间定时检查命令截止时间。
    void Drive(World& world, std::stop_token stop)
    {
        while (!stop.stop_requested())
        {
            const auto work = world.Pump();
            std::unique_lock lock(mutex);
            const auto wake = [this]
            {
                return completed || !requests.empty();
            };
            if (world.Idle())
            {
                ++idleCount;
                quiet.notify_all();
                ready.wait(lock, stop, wake);
            }
            else if (!work)
            {
                ready.wait_for(lock, stop, 10ms, wake);
            }
            completed = false;
            if (!requests.empty())
            {
                auto request = std::move(requests.front());
                requests.pop_front();
                lock.unlock();
                request(world);
            }
        }
        world.Close();
        while (!world.Idle())
        {
            if (!world.Pump())
            {
                std::unique_lock lock(mutex);
                ready.wait_for(lock, 10ms,
                               [this]
                               {
                                   return completed;
                               });
                completed = false;
            }
        }
    }
};

WorldHost::WorldHost(Setup setup)
    : m_state(std::make_unique<State>())
{
    auto* state = m_state.get();
    for (std::size_t i = 0; i < State::WorkerCount; ++i)
    {
        state->workers.emplace_back(
            [state](std::stop_token stop)
            {
                state->Work(stop);
            });
    }
    std::promise<void> started;
    auto initialized = started.get_future();
    state->owner = std::jthread(
        [state, setup = std::move(setup), signal = std::move(started)](std::stop_token stop) mutable
        {
            State::current = state;
            World* world = nullptr;
            try
            {
                world = &setup(
                    [state](World::Job job)
                    {
                        return state->Post(std::move(job));
                    });
            }
            catch (...)
            {
                signal.set_exception(std::current_exception());
                return;
            }
            signal.set_value();
            state->Drive(*world, stop);
        });
    initialized.get();
}

WorldHost::~WorldHost() = default;

void WorldHost::Invoke(std::function<void(World&)> action)
{
    if (State::current == m_state.get())
    {
        throw std::logic_error("cannot wait on this host from its owner or worker");
    }
    State::Request request(std::move(action));
    auto done = request.get_future();
    {
        std::lock_guard lock(m_state->mutex);
        m_state->requests.emplace_back(std::move(request));
    }
    m_state->ready.notify_one();
    done.get();
}

bool WorldHost::WaitIdle(std::chrono::milliseconds timeout)
{
    // 等待发生在调用线程。宿主仍可响应其他线程发来的状态查询或取消。
    std::size_t observed = 0;
    bool idle = false;
    Invoke(
        [&](World& world)
        {
            idle = world.Idle();
            observed = m_state->idleCount;
        });
    std::unique_lock lock(m_state->mutex);
    return idle || m_state->quiet.wait_for(lock, timeout,
                                           [&]
                                           {
                                               return m_state->idleCount != observed;
                                           });
}

} // namespace agent::hosts::reference
