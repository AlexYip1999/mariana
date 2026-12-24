#include "evaluation.h"

#include "eval_text.h"

namespace agent::eval
{
namespace
{

std::string JoinStrings(const std::vector<std::string>& values, const std::string& separator)
{
    std::string text;
    for (std::size_t index = 0; index < values.size(); ++index)
    {
        if (index != 0)
        {
            text += separator;
        }
        text += values[index];
    }
    return text;
}

void FillRunResult(TaskResult& result, const runtime::AgentRunResult& run)
{
    result.status = runtime::ToString(run.status);
    result.error_code = runtime::ToString(run.error_code);
    result.run_error = run.error;
    result.steps = run.steps;
    result.tool_attempts = run.tool_attempts;
    result.tools.clear();
    result.tool_results_ok.clear();
    for (const runtime::ToolExecutionRecord& execution : run.tool_executions)
    {
        result.tools.push_back(execution.call.name);
        result.tool_results_ok.push_back(execution.result.ok);
    }
}

std::string EvaluateTaskExpectation(const TaskExpectation& expectation, const TaskResult& result,
                                    const runtime::AgentRunResult& run)
{
    std::vector<std::string> failures;

    // 运行状态与执行计数
    const std::string expected_status = runtime::ToString(expectation.status);
    if (result.status != expected_status)
    {
        failures.push_back("status expected " + expected_status + ", got " + result.status);
    }
    const std::string expected_error_code = runtime::ToString(expectation.error_code);
    if (result.error_code != expected_error_code)
    {
        failures.push_back("error_code expected " + expected_error_code + ", got " + result.error_code);
    }
    if (expectation.min_steps && result.steps < *expectation.min_steps)
    {
        failures.push_back("steps expected >= " + std::to_string(*expectation.min_steps) + ", got " +
                           std::to_string(result.steps));
    }
    if (expectation.max_steps && result.steps > *expectation.max_steps)
    {
        failures.push_back("steps expected <= " + std::to_string(*expectation.max_steps) + ", got " +
                           std::to_string(result.steps));
    }

    // 工具轨迹、最终回答与召回注入
    if (expectation.tool_names && result.tools != *expectation.tool_names)
    {
        failures.push_back("tools expected " + FormatToolNames(*expectation.tool_names) + ", got " +
                           FormatToolNames(result.tools));
    }
    if (expectation.tool_results_ok && result.tool_results_ok != *expectation.tool_results_ok)
    {
        failures.push_back("tool_results_ok expected " + FormatToolResults(*expectation.tool_results_ok) + ", got " +
                           FormatToolResults(result.tool_results_ok));
    }
    if (expectation.content_contains && run.content.find(*expectation.content_contains) == std::string::npos)
    {
        failures.push_back("content does not contain: " + *expectation.content_contains);
    }
    if (expectation.request_contains && !result.request_contains)
    {
        failures.push_back("no model request contains: " + *expectation.request_contains);
    }
    return JoinStrings(failures, "; ");
}

} // namespace

TaskResult ScoreTask(const EvalTask& task, const TaskRun& run)
{
    TaskResult result;
    result.id = task.id;
    result.kind = task.kind;
    result.description = task.description;
    result.model_calls = run.model_calls;
    result.tokens = run.tokens;
    result.latency_ms = run.latency_ms;
    result.request_contains = run.request_contains;

    if (!run.setup_error.empty())
    {
        result.status = "Failed";
        result.error_code = "InternalError";
        result.run_error = run.setup_error;
        result.failure = "runtime setup failed: " + run.setup_error;
        return result;
    }
    FillRunResult(result, run.turn);
    result.failure = EvaluateTaskExpectation(task.expect, result, run.turn);
    result.passed = result.failure.empty();
    return result;
}

} // namespace agent::eval
