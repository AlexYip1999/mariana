#pragma once

#include <cstddef>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>

namespace agent::hosts::organization
{
inline bool IsValidEngine(std::string_view engine) noexcept
{
    return engine == "offline" || engine == "codex" || engine == "claude-code" || engine == "dsh";
}

inline bool IsValidIdentifier(std::string_view value) noexcept
{
    return !value.empty() && value.size() <= 128 &&
           value.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") ==
               std::string_view::npos;
}

inline bool HasVisibleText(std::string_view value) noexcept
{
    return value.find_first_not_of(" \t\n\r") != std::string_view::npos;
}

inline bool IsValidUtf8Text(const std::string& value, std::size_t limit, bool optional = false)
{
    if (value.size() > limit || value.find('\0') != std::string::npos || (!optional && !HasVisibleText(value)))
    {
        return false;
    }
    try
    {
        static_cast<void>(nlohmann::json(value).dump());
        return true;
    }
    catch (const nlohmann::json::exception&)
    {
        return false;
    }
}
} // namespace agent::hosts::organization
