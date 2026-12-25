#pragma once

#include <chrono>
#include <filesystem>
#include <functional>
#include <memory>
#include <stop_token>
#include <string>
#include <string_view>
#include <vector>

namespace agent::connectors::detail
{

struct ProcessRequest
{
    std::filesystem::path executable;
    std::vector<std::string> args;
    std::filesystem::path cwd;
    std::string input;
    std::chrono::steady_clock::time_point deadline;
    std::stop_token stop;
    // Complete stdout lines including LF. All bytes count towards the limit
    // and remain in ProcessResult even when a line is observed.
    std::function<void(std::string_view)> on_line = {};
    bool artifact_reply = false;
};

struct ProcessResult
{
    int exit_code;
    std::string output;
};

// 默认输出限 1 MiB，显式协商的产物回复另计 JSON 转义开销。
ProcessResult RunProcess(const ProcessRequest& request);

class ProcessChannel
{
  public:
    virtual ~ProcessChannel() = default;
    virtual ProcessResult Exchange(const ProcessRequest& request) = 0;
};

std::unique_ptr<ProcessChannel> OpenChannel(const ProcessRequest& request);

} // namespace agent::connectors::detail
