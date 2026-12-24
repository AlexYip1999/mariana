#pragma once

#include <chrono>
#include <filesystem>
#include <functional>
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
};

struct ProcessResult
{
    int exit_code;
    std::string output;
};

// 仅在执行线程调用。标准输入写完后关闭，输出限 1 MiB；取消、超时和传输错误抛出异常。
ProcessResult RunProcess(const ProcessRequest& request);

} // namespace agent::connectors::detail
