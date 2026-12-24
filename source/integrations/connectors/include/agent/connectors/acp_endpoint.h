#pragma once

#include <chrono>
#include <filesystem>
#include <functional>
#include <memory>
#include <stop_token>
#include <string>

#include "agent/orchestration/agent_endpoint.h"

namespace agent::connectors
{

enum class AcpEngine
{
    Codex,
    ClaudeCode,
    Dsh
};

// Command, target, phase and pseudonymous child ID. Never forward model text.
using NativeProgress =
    std::function<void(const std::string&, const std::string&, const std::string&, const std::string&)>;

// 路径只能由可信宿主指定。每个任务创建独立的 ACP 会话，不继承前一工单的上下文。
struct AcpConfig
{
    AcpEngine engine;
    std::filesystem::path node;
    std::filesystem::path bridge;
    std::filesystem::path workspace;
    std::string instructions;
    bool native_team = false;
    std::string model = {};
    NativeProgress progress = {};
};

std::unique_ptr<orchestration::AgentEndpoint> MakeAcpEndpoint(AcpConfig config);

// 只握手并检查适配器身份，不创建会话或发送模型请求。在工作线程调用。
orchestration::EndpointResult ProbeAcp(AcpConfig config, std::chrono::milliseconds timeout = std::chrono::seconds(45),
                                       std::stop_token stop = {});

} // namespace agent::connectors
