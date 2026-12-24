#pragma once

#include <string>
#include <string_view>

#ifdef AGENT_HAS_ACP
#include "agent/connectors/acp_endpoint.h"
#include "agent/hosts/organization/progress.h"
#endif
#include "agent/orchestration/agent_world.h"

namespace agent::hosts::organization
{

#ifdef AGENT_HAS_ACP
inline connectors::NativeProgress NativeObserver(const Progress& progress)
{
    if (!progress)
    {
        return {};
    }
    return [progress](const std::string& command, const std::string& target, const std::string& kind,
                      const std::string& child)
    {
        progress(command, target, {{"kind", kind}, {"agentId", child}});
    };
}
#endif

// Diagnostics can include private adapter output. Export only a known literal
// when the complete failure matches; do not trim, split or echo arbitrary text.
inline std::string PublicAcpCode(const orchestration::CommandResult& result)
{
    constexpr std::string_view prefix = "ACP: ";
    std::string_view error = result.error;
    if (result.status != orchestration::CommandStatus::Failed || !error.starts_with(prefix))
    {
        return {};
    }
    error.remove_prefix(prefix.size());
    constexpr std::string_view codes[] = {
        "agreement_required",  "authentication_required", "model_unavailable",     "engine_error",
        "adapter_unavailable", "session/new_failed",      "session/prompt_failed", "tools_disallowed",
        "input_limit",         "planner_protocol",        "native_unavailable",    "native_unverified",
        "native_limit",        "native_failed",           "assignment_invalid",    "review_invalid",
        "rework_limit",        "dispatch_report",
    };
    for (const auto code : codes)
    {
        if (error == code)
        {
            return std::string(code);
        }
    }
    return {};
}

} // namespace agent::hosts::organization
