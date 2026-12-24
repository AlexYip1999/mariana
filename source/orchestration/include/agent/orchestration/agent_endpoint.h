#pragma once

#include <array>
#include <chrono>
#include <memory>
#include <optional>
#include <stop_token>
#include <string>
#include <vector>

#include "agent/runtime/agent.h"

namespace agent::orchestration
{

// 跨线程只传值和停止令牌。timeout 已扣除在 AgentWorld 中排队的时间。
struct EndpointRequest
{
    std::string id;
    std::string target;
    std::string input;
    std::chrono::milliseconds timeout;
    std::stop_token stop;
};

enum class EndpointStatus
{
    Succeeded,
    Failed,
    Cancelled,
    Expired
};

// Out-of-band proof of delegation supplied by a trusted endpoint. Keep it
// separate from model-authored content and from any subsequent handoff.
struct NativeTeamReceipt
{
    std::array<std::string, 2> children;

    bool Valid() const
    {
        const auto digest = [](const std::string& id)
        {
            return id.size() == 12 && id.find_first_not_of("0123456789abcdef") == std::string::npos;
        };
        return digest(children[0]) && digest(children[1]) && children[0] != children[1];
    }
};

struct EndpointResult
{
    EndpointStatus status = EndpointStatus::Failed;
    std::string content;
    std::string error;
    // 仅原生 Runtime 填写，保留工具记录、执行 ID 和原有的错误信息。
    std::optional<runtime::AgentRunResult> turn;
    std::optional<NativeTeamReceipt> native_team = {};
    // Only the host can attest to completed managed subteam members, in postorder.
    std::vector<std::string> delegated;
    // Approved supervisor decisions from the managed endpoint, separate from the final answer.
    std::string coordination;
};

/// 每个绑定独占一个端点。宿主的执行队列负责异步调度，同一端点的 Execute 串行调用。
/// 在返回前结束本次工作，遵守 timeout 和 stop，不从工作线程访问 World。
class AgentEndpoint
{
  public:
    virtual ~AgentEndpoint() = default;
    virtual EndpointResult Execute(const EndpointRequest& request) = 0;
};

std::unique_ptr<AgentEndpoint> MakeRuntimeEndpoint(std::unique_ptr<runtime::Agent> agent);

} // namespace agent::orchestration
