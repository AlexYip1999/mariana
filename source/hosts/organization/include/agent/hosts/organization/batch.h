#pragma once

#include <chrono>
#include <functional>
#include <memory>
#include <string>

#include <nlohmann/json.hpp>

#include "agent/hosts/organization/progress.h"
#include "agent/orchestration/agent_endpoint.h"

namespace agent::hosts::organization
{
// A single approved dispatch. Its world is independent of the legacy, ordered team sessions.
class Batch
{
  public:
    using Factory = std::function<std::unique_ptr<orchestration::AgentEndpoint>(const std::string& memberId)>;
    explicit Batch(const nlohmann::json& request, Factory factory = {}, Progress progress = {});
    ~Batch();

    Batch(const Batch&) = delete;
    Batch& operator=(const Batch&) = delete;

    nlohmann::json Snapshot();
    nlohmann::json ReadArtifact(const nlohmann::json& request);
    void Cancel();
    bool Wait(std::chrono::milliseconds timeout);

  private:
    struct State;
    std::unique_ptr<State> m_state;
};
} // namespace agent::hosts::organization
