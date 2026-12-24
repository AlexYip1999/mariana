#pragma once

#include <cstddef>
#include <optional>
#include <string>
#include <vector>

#include "subteam.h"

namespace agent::hosts::organization
{
// Both member and after index the supervisor's approved children, never the
// global directory. Model ordinals are converted to zero-based indices here.
struct Assignment
{
    std::size_t member;
    std::string goal;
    std::vector<std::size_t> after;
};

struct Revision
{
    std::size_t member;
    std::string feedback;
};

orchestration::EndpointResult PlanAssignments(const Delegate& supervisor, const orchestration::EndpointRequest& request,
                                              const nlohmann::json& task, std::vector<Assignment>& out,
                                              const MemberOptions::Factory& factory = {});

// reports are in jobs order. An empty revision on success means acceptance.
orchestration::EndpointResult ReviewAssignments(const Delegate& supervisor,
                                                const orchestration::EndpointRequest& request,
                                                const nlohmann::json& task, const std::vector<Assignment>& jobs,
                                                const std::vector<std::string>& reports,
                                                const std::optional<Revision>& previous, std::optional<Revision>& out,
                                                const MemberOptions::Factory& factory = MemberOptions::Factory(),
                                                const TeamProgress* progress = nullptr);
} // namespace agent::hosts::organization
