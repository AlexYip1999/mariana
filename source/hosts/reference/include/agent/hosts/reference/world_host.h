#pragma once

#include <chrono>
#include <functional>
#include <memory>

#include "agent/orchestration/agent_world.h"

namespace agent::hosts::reference
{

// 示例宿主的入口线程可阻塞于命令行输入。World 在独立的宿主线程推进，Job 交给有限的工作线程。
// setup 必须返回比 WorldHost 更长寿的 World。宿主退出前停止派单、取消在途工作并收齐所有终态。
class WorldHost
{
  public:
    using World = orchestration::AgentWorld;
    using Setup = std::function<World&(World::Post)>;

    explicit WorldHost(Setup setup);
    ~WorldHost();

    WorldHost(const WorldHost&) = delete;
    WorldHost& operator=(const WorldHost&) = delete;

    // 在输入线程同步调用，操作在两次 Pump 之间执行。禁止从 World 回调或 Job 内等待自身。
    void Invoke(std::function<void(World&)> action);
    bool WaitIdle(std::chrono::milliseconds timeout);

  private:
    struct State;
    std::unique_ptr<State> m_state;
};

} // namespace agent::hosts::reference
