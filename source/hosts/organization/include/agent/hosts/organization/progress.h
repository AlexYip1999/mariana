#pragma once

#include <functional>
#include <string>

#include <nlohmann/json.hpp>

namespace agent::hosts::organization
{
// Root command id, root target and an ephemeral child event. Concurrent
// branches may call the observer from different workers.
using Progress = std::function<void(const std::string&, const std::string&, const nlohmann::json&)>;
} // namespace agent::hosts::organization
