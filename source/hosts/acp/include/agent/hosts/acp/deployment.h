#pragma once

#include <filesystem>
#include <map>
#include <memory>
#include <string>

#include "agent/connectors/acp_endpoint.h"

namespace agent::hosts::acp
{

struct Deployment
{
    std::map<std::string, std::string> engines;
};

// 只读取岗位和引擎映射，预览不依赖本地引擎安装、环境变量或账号。
Deployment LoadDeployment(const std::filesystem::path& file);

// 实例拥有独立工作目录，首次执行任务时才启动外部进程。
std::unique_ptr<orchestration::AgentEndpoint> MakeMember(
    const std::string& engine, const std::string& instructions, bool native_team = false,
    const std::string& model = std::string(), const connectors::NativeProgress& progress = connectors::NativeProgress(),
    std::shared_ptr<std::atomic<bool>> session_pressure = {});

orchestration::EndpointResult ProbeMember(const std::string& engine);

} // namespace agent::hosts::acp
