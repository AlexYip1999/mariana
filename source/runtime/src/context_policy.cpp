#include "agent/runtime/context_policy.h"

#include <cstddef>
#include <utility>
#include <vector>

#include "message_size.h"

namespace agent::runtime
{

namespace
{

std::vector<core::ChatMessage> BuildTrimmedMessages(const std::vector<core::ChatMessage>& messages,
                                                    std::size_t system_end, std::size_t start)
{
    std::vector<core::ChatMessage> trimmed;
    trimmed.reserve(system_end + messages.size() - start);
    trimmed.insert(trimmed.end(), messages.begin(), messages.begin() + static_cast<std::ptrdiff_t>(system_end));
    trimmed.insert(trimmed.end(), messages.begin() + static_cast<std::ptrdiff_t>(start), messages.end());
    return trimmed;
}

} // namespace

std::vector<core::ChatMessage> KeepRecentTurnsPolicy::Prepare(const std::vector<core::ChatMessage>& messages,
                                                              std::size_t max_chars) const
{
    std::size_t remaining_chars = max_chars == 0 ? 0 : detail::MessagesBytes(messages);
    if (remaining_chars <= max_chars)
    {
        return messages;
    }

    // Leading system messages are always kept; trimming only drops whole turns after them.
    std::size_t system_end = 0;
    while (system_end < messages.size() && messages[system_end].role == core::ChatRole::System)
    {
        ++system_end;
    }

    std::size_t last_user = messages.size();
    for (std::size_t start = system_end; start < messages.size(); ++start)
    {
        if (messages[start].role == core::ChatRole::User)
        {
            last_user = start;
            if (remaining_chars <= max_chars)
            {
                return BuildTrimmedMessages(messages, system_end, start);
            }
        }
        remaining_chars -= detail::MessageBytes(messages[start]);
    }

    // The newest turn stays intact even when it alone exceeds the budget.
    if (last_user != messages.size())
    {
        return BuildTrimmedMessages(messages, system_end, last_user);
    }

    return messages;
}

} // namespace agent::runtime
