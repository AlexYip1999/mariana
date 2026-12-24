#pragma once

#include <memory>
#include <optional>
#include <string>

#include <nlohmann/json.hpp>

#include "agent/orchestration/agent_endpoint.h"

namespace agent::hosts::organization
{

struct PlannerAdapterConfig
{
    int version = 1;
    int schema_version = 1;
    bool operator==(const PlannerAdapterConfig&) const = default;
};

// Parse and validate optional plannerAdapter config on a Session definition.
// Returns std::nullopt when omitted (legacy envelope mode).
std::optional<PlannerAdapterConfig> ParsePlannerAdapter(const nlohmann::json& definition);

// Wrap a planner endpoint so it only returns business JSON (schema v1/v2) or an
// explicit reject object, while the host binds order, revision, artifact, decision
// and evidence before Workflow::Handle validates the reply.
std::unique_ptr<orchestration::AgentEndpoint> WrapPlannerEndpoint(
    std::unique_ptr<orchestration::AgentEndpoint> inner, PlannerAdapterConfig config);

// Build the concise host prompt for plannerAdapter mode (no outer routing envelope).
std::string BuildPlannerAdapterInstructions(const std::string& label, const std::string& role,
                                            const std::string& member_instructions, const std::string& context,
                                            PlannerAdapterConfig config);

} // namespace agent::hosts::organization
