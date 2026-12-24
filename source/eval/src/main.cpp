#include <cstdlib>
#include <exception>
#include <filesystem>
#include <iostream>
#include <memory>
#include <optional>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

#include "agent/model/openai_chat_model.h"
#include "agent/transport/winhttp_transport.h"
#if defined(AGENT_HAS_ASSEMBLY)
#include "agent/hosts/common/workspace_plan.h"
#endif
#include "eval_text.h"
#include "evaluation.h"

namespace agent::eval
{
namespace
{

constexpr const char* kMockMode = "mock";
constexpr double kDefaultMinPassRate = 0.7;
constexpr const char* kWorkspaceDirectoryName = "workspace";
constexpr const char* kApiKeyEnvironmentName = "DEEPSEEK_API_KEY";

/// CLI 解析后的运行配置。
struct CliOptions
{
    // 输入与模式
    std::filesystem::path tasks_path;
    bool has_tasks_path = false;
    std::string mode = kMockMode;

    // 判定与输出
    double min_pass_rate = kDefaultMinPassRate;
    std::optional<std::filesystem::path> report_path;

    // 工作区与调试
    std::optional<std::filesystem::path> workspace;
    bool verbose = false;
    bool help = false;
};

std::string UsageText()
{
    return "usage: agent-eval --tasks <path> [--mode mock|real] [--min-pass-rate <ratio>] [--report <json>] "
           "[--workspace <dir>] [--verbose]\n"
#if defined(AGENT_HAS_ASSEMBLY)
           "       agent-eval --plan workspace\n"
#endif
           "\n"
           "  --tasks <path>           evaluation task file (JSON)\n"
           "  --mode mock|real         mock = scripted offline model (default); real = DeepSeek API\n"
           "  --min-pass-rate <ratio>  required pass ratio in [0, 1] (default: 0.70)\n"
           "  --report <json>          write a JSON report to this path\n"
           "  --workspace <dir>        fixture workspace (default: <tasks dir>/workspace)\n"
           "  --verbose                print extra per-task details\n";
}

std::string ReadEnvironmentVariable(const char* name)
{
    const char* value = std::getenv(name);
    return value == nullptr ? std::string() : std::string(value);
}

bool IsSupportedMode(const std::string& mode)
{
    return mode == kMockMode || mode == kRealMode;
}

bool ParseRatio(const std::string& text, double& value, std::string& error)
{
    if (text.empty())
    {
        error = "must not be empty";
        return false;
    }
    char* end = nullptr;
    const double parsed = std::strtod(text.c_str(), &end);
    if (end == nullptr || end == text.c_str() || *end != '\0')
    {
        error = "must be a number: " + text;
        return false;
    }
    if (!(parsed >= 0.0 && parsed <= 1.0))
    {
        error = "must be within [0, 1]: " + text;
        return false;
    }
    value = parsed;
    return true;
}

bool ResolveWorkspace(const CliOptions& options, const std::filesystem::path& tasks_path,
                      std::filesystem::path& workspace, std::string& error)
{
    std::filesystem::path candidate =
        options.workspace ? *options.workspace : tasks_path.parent_path() / kWorkspaceDirectoryName;
    std::error_code filesystem_error;
    if (!std::filesystem::is_directory(candidate, filesystem_error) || filesystem_error)
    {
        error = "workspace directory not found: " + PathText(candidate);
        return false;
    }
    workspace = std::filesystem::weakly_canonical(candidate, filesystem_error);
    if (filesystem_error)
    {
        error = "cannot resolve workspace directory: " + PathText(candidate);
        return false;
    }
    return true;
}

bool ConsumeOptionValue(const std::vector<std::string>& arguments, std::size_t& index, std::string& value,
                        std::string& error)
{
    if (index + 1 >= arguments.size())
    {
        error = "missing value for option " + arguments[index];
        return false;
    }
    ++index;
    value = arguments[index];
    return true;
}

bool ParseCliOptions(const std::vector<std::string>& arguments, CliOptions& options, std::string& error)
{
    for (std::size_t index = 0; index < arguments.size(); ++index)
    {
        const std::string& argument = arguments[index];
        std::string value;
        if (argument == "--help" || argument == "-h")
        {
            options.help = true;
        }
        else if (argument == "--verbose" || argument == "-v")
        {
            options.verbose = true;
        }
        else if (argument == "--tasks")
        {
            if (!ConsumeOptionValue(arguments, index, value, error))
            {
                return false;
            }
            options.tasks_path = std::filesystem::path(value);
            options.has_tasks_path = true;
        }
        else if (argument == "--mode")
        {
            if (!ConsumeOptionValue(arguments, index, value, error))
            {
                return false;
            }
            if (!IsSupportedMode(value))
            {
                error = "unsupported mode: " + value + " (expected mock or real)";
                return false;
            }
            options.mode = value;
        }
        else if (argument == "--min-pass-rate")
        {
            if (!ConsumeOptionValue(arguments, index, value, error))
            {
                return false;
            }
            std::string ratio_error;
            if (!ParseRatio(value, options.min_pass_rate, ratio_error))
            {
                error = "--min-pass-rate " + ratio_error;
                return false;
            }
        }
        else if (argument == "--report")
        {
            if (!ConsumeOptionValue(arguments, index, value, error))
            {
                return false;
            }
            options.report_path = std::filesystem::path(value);
        }
        else if (argument == "--workspace")
        {
            if (!ConsumeOptionValue(arguments, index, value, error))
            {
                return false;
            }
            options.workspace = std::filesystem::path(value);
        }
        else
        {
            error = "unknown argument: " + argument;
            return false;
        }
    }

    // 循环结束后校验必填项；--help 优先返回
    if (options.help)
    {
        return true;
    }
    if (!options.has_tasks_path)
    {
        error = "missing required option: --tasks <path>";
        return false;
    }
    return true;
}

} // namespace

int RunCli(const std::vector<std::string>& arguments)
{
    CliOptions options;
    std::string error;
    if (!ParseCliOptions(arguments, options, error))
    {
        std::cerr << "error: " << error << "\n\n" << UsageText();
        return 2;
    }
    if (options.help)
    {
        std::cout << UsageText();
        return 0;
    }

    std::filesystem::path tasks_file = options.tasks_path;
    std::error_code filesystem_error;
    if (!std::filesystem::is_regular_file(tasks_file, filesystem_error) || filesystem_error)
    {
        std::cerr << "error: tasks file not found: " << PathText(tasks_file) << "\n";
        return 2;
    }
    tasks_file = std::filesystem::weakly_canonical(tasks_file, filesystem_error);
    if (filesystem_error)
    {
        std::cerr << "error: cannot resolve tasks file: " << PathText(options.tasks_path) << "\n";
        return 2;
    }

    std::vector<EvalTask> tasks;
    if (!LoadTasks(tasks_file, tasks, error))
    {
        std::cerr << "error: " << error << "\n";
        return 2;
    }

    std::filesystem::path workspace;
    if (!ResolveWorkspace(options, tasks_file, workspace, error))
    {
        std::cerr << "error: " << error << "\n";
        return 2;
    }

    std::shared_ptr<core::ChatModel> real_model;
    if (options.mode == kRealMode)
    {
        const std::string api_key = ReadEnvironmentVariable(kApiKeyEnvironmentName);
        if (api_key.empty())
        {
            std::cerr << "error: real mode requires the " << kApiKeyEnvironmentName << " environment variable\n";
            return 2;
        }
#if defined(_WIN32)
        model::OpenAiConfig config;
        config.api_key = api_key;
        real_model = std::make_shared<model::OpenAiChatModel>(std::make_shared<transport::WinHttpTransport>(),
                                                              std::move(config));
#else
        std::cerr << "error: real mode requires the WinHTTP transport, which is available on Windows only\n";
        return 2;
#endif
    }

    std::cout << "agent-eval: mode=" << options.mode << " tasks=" << tasks.size()
              << " workspace=" << PathText(workspace) << "\n";

    TaskReport report;
    report.mode = options.mode;
    report.tasks_file = tasks_file;
    report.workspace = workspace;
    report.threshold = options.min_pass_rate;
    report.results.reserve(tasks.size());
    for (const EvalTask& task : tasks)
    {
        TaskResult result = ScoreTask(task, RunTask(task, workspace, options.mode, real_model));
        if (result.passed)
        {
            ++report.passed;
        }
        PrintTaskLine(result, options.verbose);
        report.results.push_back(std::move(result));
    }

    PrintSummary(report);

    if (options.report_path)
    {
        if (!WriteReport(*options.report_path, report, error))
        {
            std::cerr << "error: " << error << "\n";
            return 2;
        }
        std::cout << "report: " << PathText(*options.report_path) << "\n";
    }

    const bool meets_threshold = report.PassRate() + 1e-9 >= report.threshold;
    return meets_threshold ? 0 : 1;
}

} // namespace agent::eval

int main(int argc, char** argv)
{
    std::vector<std::string> arguments;
    arguments.reserve(static_cast<std::size_t>(argc > 0 ? argc - 1 : 0));
    for (int index = 1; index < argc; ++index)
    {
        arguments.emplace_back(argv[index]);
    }

    try
    {
#if defined(AGENT_HAS_ASSEMBLY)
        if (auto code = agent::hosts::common::TryPreviewWorkspace(arguments, std::cout, std::cerr))
        {
            return *code;
        }
#endif
        return agent::eval::RunCli(arguments);
    }
    catch (const std::exception& error)
    {
        std::cerr << "fatal: " << error.what() << "\n";
        return 2;
    }
    catch (...)
    {
        std::cerr << "fatal: unknown error\n";
        return 2;
    }
}
