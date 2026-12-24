#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "agent/core/chat_model.h"
#include "agent/core/memory.h"
#include "agent/runtime/agent_run.h"

namespace agent::eval
{

inline constexpr const char* kRealMode = "real";
inline constexpr int kDefaultMaxSteps = 8;
inline constexpr std::size_t kDefaultMaxToolCalls = 64;
inline constexpr std::size_t kDefaultMaxToolOutputBytes = 32 * 1024;
inline constexpr const char* kDefaultSystemPrompt = "You are an offline evaluation agent. Answer concisely.";

/// 单条任务的期望结果；未填写的可选字段不做校验。
struct TaskExpectation
{
    // 运行结果
    runtime::RunStatus status = runtime::RunStatus::Completed;
    runtime::RunErrorCode error_code = runtime::RunErrorCode::None;

    // 执行计数
    std::optional<int> min_steps;
    std::optional<int> max_steps;

    // 工具轨迹
    std::optional<std::vector<std::string>> tool_names;
    std::optional<std::vector<bool>> tool_results_ok;

    // 最终回答内容与召回注入
    std::optional<std::string> content_contains;
    std::optional<std::string> request_contains;
};

/// 一条评测任务：输入、记忆种子、执行预算、mock 脚本与期望。
struct EvalTask
{
    // 标识与说明
    std::string id;
    std::string kind;
    std::string description;

    // 输入与提示词
    std::string input;
    std::string system_prompt = kDefaultSystemPrompt;

    // 多轮输入：首次 input 之后依次对同一 Agent 继续 Send
    std::vector<std::string> follow_up_inputs;

    // 执行预算
    int max_steps = kDefaultMaxSteps;
    std::size_t max_tool_calls = kDefaultMaxToolCalls;
    std::size_t max_tool_output_bytes = kDefaultMaxToolOutputBytes;

    // 长期记忆种子：非空时写入 InMemoryMemoryStore 并启用召回
    std::vector<core::MemoryRecord> memory;

    // mock 模式脚本：按顺序返回的模型响应
    std::vector<core::ChatResponse> script;

    // 判定条件
    TaskExpectation expect;
};

/// 单次任务的原始观测。判分后只在 TaskResult 中保留报告所需字段。
struct TaskRun
{
    runtime::AgentRunResult turn;
    std::string setup_error;
    int model_calls = 0;
    std::int64_t tokens = 0;
    bool request_contains = false;
    std::int64_t latency_ms = 0;
};

/// 单条任务的执行与判定记录。
struct TaskResult
{
    // 标识与说明
    std::string id;
    std::string kind;
    std::string description;

    // 判定
    bool passed = false;
    std::string failure;

    // 运行结果
    std::string status;
    std::string error_code;
    std::string run_error;

    // 执行计数
    int steps = 0;
    std::size_t tool_attempts = 0;

    // 工具轨迹
    std::vector<std::string> tools;
    std::vector<bool> tool_results_ok;

    // 模型调用与 token 用量
    int model_calls = 0;
    std::int64_t tokens = 0;

    // 召回注入实测：是否满足 expect.request_contains（未要求时为 false）
    bool request_contains = false;

    // 耗时
    std::int64_t latency_ms = 0;
};

struct TaskReport
{
    std::string mode;
    std::filesystem::path tasks_file;
    std::filesystem::path workspace;
    double threshold = 0;
    std::vector<TaskResult> results;
    int passed = 0;

    double PassRate() const
    {
        return results.empty() ? 0.0 : static_cast<double>(passed) / static_cast<double>(results.size());
    }
};

bool LoadTasks(const std::filesystem::path& path, std::vector<EvalTask>& tasks, std::string& error);
TaskRun RunTask(const EvalTask& task, const std::filesystem::path& workspace, const std::string& mode,
                const std::shared_ptr<core::ChatModel>& real_model);
TaskResult ScoreTask(const EvalTask& task, const TaskRun& run);
void PrintTaskLine(const TaskResult& result, bool verbose);
void PrintSummary(const TaskReport& report);
bool WriteReport(const std::filesystem::path& path, const TaskReport& report, std::string& error);

} // namespace agent::eval
