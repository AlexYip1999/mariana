#pragma once

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cstdlib>
#include <optional>
#include <semaphore>
#include <stop_token>
#include <string>

#include "agent/orchestration/agent_endpoint.h"

namespace agent::hosts::organization
{
// Optional pacing for an offline exercise. Wait on the individual worker,
// so parallel jobs overlap and the command and progress paths stay responsive.
inline std::optional<orchestration::EndpointResult> OfflineWork(
    const orchestration::EndpointRequest& request, const char* setting = std::getenv("MARIANA_OFFLINE_WORK_MS"))
{
    if (!setting)
    {
        return {};
    }
    const auto* end = setting + std::char_traits<char>::length(setting);
    unsigned duration = 0;
    const auto parsed = std::from_chars(setting, end, duration);
    if (parsed.ec != std::errc() || parsed.ptr != end || duration < 50 || duration > 3000)
    {
        return {};
    }

    using Clock = std::chrono::steady_clock;
    const auto start = Clock::now();
    const auto until = start + std::min(request.timeout, std::chrono::milliseconds(duration));
    std::binary_semaphore wake{0};
    std::stop_callback cancel(request.stop,
                              [&]
                              {
                                  wake.release();
                              });
    while (Clock::now() < until && !wake.try_acquire_until(until))
    {
        // A timed semaphore acquisition may fail spuriously.
    }
    if (request.stop.stop_requested())
    {
        return orchestration::EndpointResult{
            orchestration::EndpointStatus::Cancelled, {}, "offline work cancelled", {}};
    }
    if (Clock::now() - start >= request.timeout)
    {
        return orchestration::EndpointResult{orchestration::EndpointStatus::Expired, {}, "offline work expired", {}};
    }
    return {};
}
} // namespace agent::hosts::organization
