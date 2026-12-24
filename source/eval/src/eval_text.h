#pragma once

#include <filesystem>
#include <string>
#include <vector>

namespace agent::eval
{

inline std::string PathText(const std::filesystem::path& path)
{
    const std::u8string utf8 = path.u8string();
    return std::string(utf8.begin(), utf8.end());
}

inline std::string FormatToolNames(const std::vector<std::string>& names)
{
    std::string text = "[";
    for (std::size_t index = 0; index < names.size(); ++index)
    {
        if (index != 0)
        {
            text += ", ";
        }
        text += names[index];
    }
    text += "]";
    return text;
}

inline std::string FormatToolResults(const std::vector<bool>& values)
{
    std::string text = "[";
    for (std::size_t index = 0; index < values.size(); ++index)
    {
        if (index != 0)
        {
            text += ", ";
        }
        text += values[index] ? "true" : "false";
    }
    text += "]";
    return text;
}

} // namespace agent::eval
