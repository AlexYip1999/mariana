#pragma once

#include <cstddef>
#include <vector>

#include "agent/core/message.h"

namespace agent::runtime::detail
{

// 历史裁剪、请求注入和压缩阈值使用相同的字节估算，不包含传输层的消息封装。
inline std::size_t MessageBytes(const core::ChatMessage& message)
{
    std::size_t total = message.content.size() + message.tool_call_id.size();
    for (const auto& call : message.tool_calls)
    {
        total += call.id.size() + call.name.size() + call.arguments_json.size();
    }
    return total;
}

inline std::size_t MessagesBytes(const std::vector<core::ChatMessage>& messages)
{
    std::size_t total = 0;
    for (const auto& message : messages)
    {
        total += MessageBytes(message);
    }
    return total;
}

} // namespace agent::runtime::detail
