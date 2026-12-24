#include "evaluation.h"

#include <fstream>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <utility>

#include <nlohmann/json.hpp>

#include "eval_text.h"

namespace agent::eval
{
namespace
{

std::string FormatRatio(double value)
{
    std::ostringstream stream;
    stream << std::fixed << std::setprecision(3) << value;
    return stream.str();
}

bool WriteTextFile(const std::filesystem::path& path, const std::string& text, std::string& error)
{
    std::ofstream file(path, std::ios::binary | std::ios::trunc);
    if (!file)
    {
        error = "cannot open file for writing: " + PathText(path);
        return false;
    }
    file << text;
    if (!file.good())
    {
        error = "cannot write file: " + PathText(path);
        return false;
    }
    return true;
}

nlohmann::json BuildReportJson(const TaskReport& summary)
{
    nlohmann::json report;
    report["tool"] = "agent-eval";
    report["mode"] = summary.mode;
    report["tasks_file"] = PathText(summary.tasks_file);
    report["workspace"] = PathText(summary.workspace);
    report["passed"] = summary.passed;
    report["total"] = static_cast<int>(summary.results.size());
    report["pass_rate"] = summary.PassRate();
    report["threshold"] = summary.threshold;

    // 逐条任务的明细结果
    nlohmann::json task_results = nlohmann::json::array();
    for (const TaskResult& result : summary.results)
    {
        nlohmann::json item;
        item["id"] = result.id;
        item["kind"] = result.kind;
        item["description"] = result.description;
        item["passed"] = result.passed;
        item["failure"] = result.failure;
        item["status"] = result.status;
        item["error_code"] = result.error_code;
        item["run_error"] = result.run_error;
        item["steps"] = result.steps;
        item["tool_attempts"] = static_cast<std::uint64_t>(result.tool_attempts);
        item["tools"] = result.tools;
        nlohmann::json tool_results = nlohmann::json::array();
        for (const bool ok : result.tool_results_ok)
        {
            tool_results.push_back(ok);
        }
        item["tool_results_ok"] = std::move(tool_results);
        item["model_calls"] = result.model_calls;
        item["tokens"] = result.tokens;
        item["request_contains"] = result.request_contains;
        item["latency_ms"] = result.latency_ms;
        task_results.push_back(std::move(item));
    }
    report["results"] = std::move(task_results);
    return report;
}

} // namespace

void PrintTaskLine(const TaskResult& result, bool verbose)
{
    std::cout << (result.passed ? "[PASS] " : "[FAIL] ") << result.id << " kind=" << result.kind
              << " steps=" << result.steps << " tools=" << FormatToolNames(result.tools)
              << " latency_ms=" << result.latency_ms << " tokens=" << result.tokens;
    if (!result.passed)
    {
        std::cout << " failure=" << result.failure;
    }
    std::cout << "\n";
    if (!verbose)
    {
        return;
    }
    std::cout << "       status=" << result.status << " error_code=" << result.error_code
              << " tool_attempts=" << result.tool_attempts << " model_calls=" << result.model_calls
              << " tool_results_ok=" << FormatToolResults(result.tool_results_ok)
              << " request_contains=" << (result.request_contains ? "true" : "false");
    if (!result.run_error.empty())
    {
        std::cout << " run_error=" << result.run_error;
    }
    std::cout << "\n";
}

void PrintSummary(const TaskReport& report)
{
    std::cout << "summary: passed=" << report.passed << " total=" << report.results.size()
              << " pass_rate=" << FormatRatio(report.PassRate()) << " threshold=" << FormatRatio(report.threshold)
              << "\n";
}

bool WriteReport(const std::filesystem::path& path, const TaskReport& report, std::string& error)
{
    const nlohmann::json json = BuildReportJson(report);
    const std::string text = json.dump(2, ' ', false, nlohmann::json::error_handler_t::replace) + "\n";
    return WriteTextFile(path, text, error);
}

} // namespace agent::eval
