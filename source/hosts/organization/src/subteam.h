#pragma once

#include <chrono>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "agent/hosts/organization/progress.h"
#include "agent/orchestration/agent_endpoint.h"

namespace agent::hosts::organization
{
// Valid for one synchronous Execute call, including all nested workers.
// Always address the outer command, even when a child is itself a supervisor.
struct TeamProgress
{
    const orchestration::EndpointRequest& request;
    const Progress& observer;

    void Emit(const char* kind, const std::string& id, int attempt = 0, nlohmann::json fields = nullptr) const noexcept;
    void Stop(const std::string& id, orchestration::EndpointStatus status, int attempt = 0) const noexcept;
};

struct Delegate
{
    std::string id;
    std::string name;
    std::string engine;
    std::string model;
    std::string instructions;
    std::string context;
    std::vector<Delegate> children;
    bool autonomous = false;
    std::vector<std::string> skills;
    bool operator==(const Delegate&) const = default;
};

// A private, approved snapshot. Only PublicFields may contribute to a status response.
struct MemberOptions
{
    using Endpoint = std::unique_ptr<orchestration::AgentEndpoint>;
    using Factory = std::function<Endpoint(const std::string&)>;

    std::string model;
    std::vector<Delegate> children;
    std::vector<std::string> expected;
    bool autonomous = false;
    std::string name;
    std::string engine;

    bool Dynamic() const;
    static constexpr const char* Synthesis =
        "\nThis is the final synthesis step. Your host has already carried out your delegation decision. "
        "If reports are present, your team completed the listed goals and passed your review. "
        "Each after list names predecessor reports supplied by the host. Independent work was scheduled together. "
        "An attempts count of two means the report was revised or recomputed. Only latest reports are provided. "
        "If reports are absent, you chose to handle the task yourself. Do not delegate again or invent results.";

    static MemberOptions Parse(const nlohmann::json& row, bool offline, bool nativeTeam);
    void PublicFields(nlohmann::json& member) const;
    std::chrono::seconds Timeout() const;
    Endpoint Wrap(Endpoint lead, const std::string& goal, const Factory& factory,
                  const Progress& progress = Progress()) const;
    bool operator==(const MemberOptions&) const = default;
};

MemberOptions::Endpoint MakeSpecialist(const Delegate& item);
} // namespace agent::hosts::organization
