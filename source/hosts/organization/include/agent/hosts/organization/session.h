#pragma once

#include <chrono>
#include <memory>
#include <string>

#include <nlohmann/json.hpp>

#include "agent/hosts/organization/progress.h"

namespace agent::hosts::organization
{

// CLI 与 Hub 共用同一份部署定义和工单状态。对外只提供可序列化的值快照。
class Session
{
  public:
    // 解析和校验不创建端点、线程或工作目录。
    static bool HasAcp() noexcept;
    static nlohmann::json Plan(const nlohmann::json& definition);

    explicit Session(const nlohmann::json& definition, Progress progress = {});
    ~Session();

    Session(const Session&) = delete;
    Session& operator=(const Session&) = delete;

    nlohmann::json Snapshot();
    void Dispatch(const std::string& id, const std::string& method, const std::string& text);
    void SetMethod(const std::string& member, const std::string& method, bool available);
    void Cancel(const std::string& id);

    // 只等待调度器空闲。工单可能仍在等待外部能力事件。
    bool Wait(std::chrono::milliseconds timeout);

  private:
    struct State;
    std::unique_ptr<State> m_state;
};

} // namespace agent::hosts::organization
