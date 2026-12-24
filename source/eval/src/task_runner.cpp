#include "evaluation.h"

#include <chrono>
#include <exception>
#include <utility>

#include "agent/core/message.h"
#include "agent/core/system_registry.h"
#include "agent/hosts/common/tool_catalog.h"
#include "agent/plugins/memory/in_memory_store.h"
#include "agent/runtime/agent.h"
#include "agent/runtime/agent_profile.h"
#include "agent/runtime/agent_runner.h"
#include "agent/runtime/context_policy.h"
#include "agent/runtime/run_context.h"
#include "agent/runtime/tool_dispatcher.h"
#include "agent/runtime/tool_output_policy.h"
#include "agent/runtime/tool_policy.h"

namespace agent::eval
{
namespace
{

constexpr int kDefaultMaxTokens = 1024;
constexpr const char* kDefaultModel = "deepseek-flash";
constexpr const char* kAgentName = "agent-eval";
constexpr const char* kAgentVersion = "0.1.0";

/// 一次执行尝试：setup_error 非空表示会话没有跑起来。
struct RunAttempt
{
    // 首轮执行结果
    runtime::AgentRunResult result;
    std::string setup_error;

    // 多轮复用：首次 Send 之后继续执行 follow_up_inputs
    std::shared_ptr<runtime::Agent> agent;
};

/// mock 模式模型：按脚本顺序返回 ChatResponse，脚本耗尽后返回 ModelFailure。
class ScriptedChatModel final : public core::ChatModel
{
  public:
    explicit ScriptedChatModel(std::vector<core::ChatResponse> responses)
        : m_responses(std::move(responses))
    {}

    core::ChatResponse Chat(const core::ChatRequest&) override
    {
        if (m_next >= m_responses.size())
        {
            core::ChatResponse response;
            response.ok = false;
            response.error = "mock script exhausted: no more scripted responses";
            response.error_code = core::CallError::ModelFailure;
            return response;
        }
        core::ChatResponse response = m_responses[m_next];
        ++m_next;
        return response;
    }

  private:
    std::vector<core::ChatResponse> m_responses;
    std::size_t m_next = 0;
};

/// 模型装饰器：累计 usage 与调用次数，供 token / model_calls 指标使用。
class TrackingChatModel final : public core::ChatModel
{
  public:
    explicit TrackingChatModel(std::shared_ptr<core::ChatModel> inner)
        : m_inner(std::move(inner))
    {}

    core::ChatResponse Chat(const core::ChatRequest& request) override
    {
        if (!m_inner)
        {
            core::ChatResponse response;
            response.ok = false;
            response.error = "chat model is not configured";
            response.error_code = core::CallError::ModelFailure;
            return response;
        }
        core::ChatResponse response = m_inner->Chat(request);
        ++m_calls;
        m_usage.prompt_tokens += response.usage.prompt_tokens;
        m_usage.completion_tokens += response.usage.completion_tokens;
        m_usage.total_tokens += response.usage.total_tokens;
        return response;
    }

    const core::ChatUsage& Usage() const
    {
        return m_usage;
    }

    int Calls() const
    {
        return m_calls;
    }

  private:
    std::shared_ptr<core::ChatModel> m_inner;
    core::ChatUsage m_usage;
    int m_calls = 0;
};

/// 模型装饰器：记录每次 ChatRequest 拷贝，用于验证召回内容是否真的注入了 prompt。
class RecordingChatModel final : public core::ChatModel
{
  public:
    explicit RecordingChatModel(std::shared_ptr<core::ChatModel> inner)
        : m_inner(std::move(inner))
    {}

    core::ChatResponse Chat(const core::ChatRequest& request) override
    {
        m_requests.push_back(request);
        if (!m_inner)
        {
            core::ChatResponse response;
            response.ok = false;
            response.error = "chat model is not configured";
            response.error_code = core::CallError::ModelFailure;
            return response;
        }
        return m_inner->Chat(request);
    }

    /// 整个任务期间是否有任一请求的任一 message.content 包含 text。
    bool ContainsText(const std::string& text) const
    {
        for (const core::ChatRequest& request : m_requests)
        {
            for (const core::ChatMessage& message : request.messages)
            {
                if (message.content.find(text) != std::string::npos)
                {
                    return true;
                }
            }
        }
        return false;
    }

  private:
    std::shared_ptr<core::ChatModel> m_inner;
    std::vector<core::ChatRequest> m_requests;
};

runtime::AgentProfile MakeTaskProfile(const EvalTask& task, const hosts::common::ToolCatalog& catalog)
{
    runtime::AgentProfile profile;
    profile.model = kDefaultModel;
    profile.system_prompt = task.system_prompt;
    profile.tool_names = catalog.Names();
    profile.temperature = 0.0;
    profile.max_tokens = kDefaultMaxTokens;
    profile.max_steps = task.max_steps;
    profile.max_tool_calls = task.max_tool_calls;
    profile.max_tool_output_bytes = task.max_tool_output_bytes;

    // 长期记忆：非空种子时启用召回；recall_scopes 留空 = 不限制 scope
    if (!task.memory.empty())
    {
        profile.memory_policy.enable_recall = true;
    }
    return profile;
}

std::shared_ptr<TrackingChatModel> CreateTaskModel(const EvalTask& task, const std::string& mode,
                                                   const std::shared_ptr<core::ChatModel>& real_model)
{
    if (mode == kRealMode)
    {
        return std::make_shared<TrackingChatModel>(real_model);
    }
    return std::make_shared<TrackingChatModel>(std::make_shared<ScriptedChatModel>(task.script));
}

/// 把任务里的 seed 记忆写入 InMemoryMemoryStore，并挂到 dependencies；无种子时不启用。
bool SeedMemory(const EvalTask& task, runtime::RunnerDependencies& dependencies, std::string& error)
{
    if (task.memory.empty())
    {
        return true;
    }
    auto store = std::make_shared<plugins::memory::InMemoryMemoryStore>();
    for (const core::MemoryRecord& record : task.memory)
    {
        std::string remember_error;
        if (!store->Remember(record, remember_error))
        {
            error = "cannot seed memory record \"" + record.id + "\": " + remember_error;
            return false;
        }
    }
    dependencies.memory = std::move(store);
    return true;
}

RunAttempt ExecuteTask(const EvalTask& task, const std::filesystem::path& workspace,
                       const std::shared_ptr<core::ChatModel>& model)
{
    RunAttempt attempt;
    const auto catalog = hosts::common::WorkspaceToolCatalog();
    auto tools = catalog.CreateRegistry(workspace, attempt.setup_error);
    if (!tools)
    {
        return attempt;
    }

    const runtime::AgentProfile profile = MakeTaskProfile(task, catalog);
    runtime::RunnerDependencies dependencies;
    dependencies.model = model;
    dependencies.tools = tools;
    dependencies.tool_policy = std::make_shared<runtime::AllowListToolPolicy>(profile.tool_names);
    dependencies.context_policy = std::make_shared<runtime::KeepRecentTurnsPolicy>();
    dependencies.tool_output_policy = std::make_shared<runtime::TruncateToolOutputPolicy>();
    dependencies.tool_scheduler = std::make_shared<runtime::InlineToolScheduler>();
    dependencies.systems = std::make_shared<core::SystemRegistry>();

    // 长期记忆：先写入 seed 记录；失败则本次尝试不启动会话
    std::string memory_error;
    if (!SeedMemory(task, dependencies, memory_error))
    {
        attempt.setup_error = memory_error;
        return attempt;
    }

    try
    {
        auto runner = std::make_shared<runtime::AgentRunner>(std::move(dependencies));
        runtime::AgentDescriptor descriptor;
        descriptor.id.value = task.id;
        descriptor.name = kAgentName;
        descriptor.version = kAgentVersion;
        descriptor.capabilities = profile.tool_names;
        runtime::AgentDependencies agent_dependencies;
        agent_dependencies.executor = runner;
        attempt.agent = std::make_shared<runtime::Agent>(descriptor, profile, agent_dependencies, "eval-" + task.id);
        runtime::RunOptions run_options;
        run_options.run_id = task.id;
        attempt.result = attempt.agent->Send(task.input, run_options);
    }
    catch (const std::exception& error)
    {
        attempt.setup_error = error.what();
    }
    catch (...)
    {
        attempt.setup_error = "unknown exception";
    }
    return attempt;
}

/// 首轮成功后在同一个 Agent 上继续 follow_up_inputs；任一失败即停止，保留最后一轮结果。
void RunFollowUpTurns(const EvalTask& task, RunAttempt& attempt)
{
    if (!attempt.agent || !attempt.result.Ok())
    {
        return;
    }
    for (std::size_t index = 0; index < task.follow_up_inputs.size(); ++index)
    {
        runtime::RunOptions options;
        options.run_id = task.id + "-turn-" + std::to_string(index + 2);
        attempt.result = attempt.agent->Send(task.follow_up_inputs[index], options);
        if (!attempt.result.Ok())
        {
            break;
        }
    }
}

} // namespace

TaskRun RunTask(const EvalTask& task, const std::filesystem::path& workspace, const std::string& mode,
                const std::shared_ptr<core::ChatModel>& real_model)
{
    TaskRun result;
    const auto tracker = CreateTaskModel(task, mode, real_model);
    const auto recorder = std::make_shared<RecordingChatModel>(tracker);
    const auto started = std::chrono::steady_clock::now();
    RunAttempt attempt = ExecuteTask(task, workspace, recorder);
    if (attempt.setup_error.empty())
    {
        RunFollowUpTurns(task, attempt);
    }

    const auto finished = std::chrono::steady_clock::now();
    result.latency_ms = std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count();
    result.model_calls = tracker->Calls();
    result.tokens = tracker->Usage().total_tokens;
    if (task.expect.request_contains)
    {
        result.request_contains = recorder->ContainsText(*task.expect.request_contains);
    }
    result.turn = std::move(attempt.result);
    result.setup_error = std::move(attempt.setup_error);
    return result;
}

} // namespace agent::eval
