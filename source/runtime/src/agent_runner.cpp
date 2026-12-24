#include "agent/runtime/agent_runner.h"

#include <algorithm>
#include <cstddef>
#include <exception>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <utility>

#include "agent/core/utf8.h"
#include "agent/runtime/composition.h"
#include "agent/runtime/system_notifier.h"
#include "agent/runtime/turn_transaction.h"
#include "message_size.h"

namespace agent::runtime
{
namespace
{

constexpr const char* kMemoryTag = "memory";
constexpr const char* kContextTag = "context";

RunOutcome Decided(RunOutcome result, RunStatus status, RunErrorCode code, std::string error,
                   std::string content = std::string())
{
    result.status = status;
    result.error_code = code;
    result.error = std::move(error);
    result.content = std::move(content);
    return result;
}

RunOutcome Interrupted(RunOutcome result, RunErrorCode code)
{
    if (code == RunErrorCode::Cancelled)
    {
        return Decided(std::move(result), RunStatus::Cancelled, code, "agent turn cancelled");
    }
    return Decided(std::move(result), RunStatus::BudgetExceeded, code, "agent turn deadline exceeded");
}

bool IsFatalToolError(RunErrorCode code)
{
    return code == RunErrorCode::ToolCallLimit || code == RunErrorCode::ToolOutputLimit ||
           code == RunErrorCode::InvalidToolCall;
}

bool HasIncompleteResponse(const core::ChatResponse& response)
{
    return response.finish_reason == "length" || response.finish_reason == "content_filter" ||
           response.finish_reason == "insufficient_system_resource";
}

bool HasValidToolCalls(const std::vector<core::ToolCall>& calls)
{
    std::set<std::string> ids;
    for (const auto& call : calls)
    {
        if (call.id.empty() || !core::IsValidToolName(call.name) || !ids.insert(call.id).second)
        {
            return false;
        }
    }
    return true;
}

// nullopt 表示放不下，0 沿用 Provider 和 MemoryQuery 的不限预算约定。
std::optional<std::size_t> PayloadBudget(std::size_t limit, std::size_t used, const std::string& tag)
{
    if (limit == 0)
    {
        return 0;
    }
    const std::size_t wrapper = 2 * tag.size() + 7; // <tag>\n...\n</tag>
    if (used >= limit || limit - used <= wrapper)
    {
        return std::nullopt;
    }
    return limit - used - wrapper;
}

/// 按当前 Step 的可用预算插入系统消息，返回实际占用的字节数。保留初次召回的原始快照。
std::size_t InjectTaggedContext(std::vector<core::ChatMessage>& messages, const std::string& tag,
                                const std::string& payload, std::size_t budget)
{
    const auto bytes = budget == 0 ? payload.size() : core::Utf8PrefixSize(payload, budget);
    if (bytes == 0)
    {
        return 0;
    }

    core::ChatMessage message;
    message.role = core::ChatRole::System;
    message.content = "<" + tag + ">\n";
    message.content.append(payload, 0, bytes);
    message.content += "\n</" + tag + ">";
    const auto used = message.content.size();

    for (std::size_t index = messages.size(); index > 0; --index)
    {
        if (messages[index - 1].role == core::ChatRole::User)
        {
            messages.insert(messages.begin() + static_cast<std::ptrdiff_t>(index - 1), std::move(message));
            return used;
        }
    }
    messages.push_back(std::move(message));
    return used;
}

/// 每轮调用一次 ContextProvider；失败返回 false（fail-closed），由调用方转成 RunOutcome。
bool BuildProviderContext(core::ContextProvider& provider, const std::string& user_input, std::size_t payload_budget,
                          const RunContext& context, std::string& context_json, std::string& error)
{
    core::AgentContextRequest request;
    request.session_id = context.session_id;
    request.run_id = context.run_id;
    request.user_input = user_input;
    request.max_context_chars = payload_budget;
    request.call = context.call;

    core::AgentContextResult result;
    try
    {
        result = provider.BuildContext(request);
    }
    catch (const std::exception& provider_error)
    {
        error = std::string("context provider threw: ") + provider_error.what();
        return false;
    }
    catch (...)
    {
        error = "context provider threw an unknown exception";
        return false;
    }

    if (!result.ok)
    {
        error = result.error.empty() ? "context provider failed" : result.error;
        return false;
    }

    if (payload_budget > 0 && result.context_json.size() > payload_budget)
    {
        result.context_json.resize(core::Utf8PrefixSize(result.context_json, payload_budget));
    }
    context_json = std::move(result.context_json);
    return true;
}

/// 每轮调用一次 MemoryStore；召回失败降级为空（记忆是增强项，不阻塞决策）。
void BuildMemoryContext(core::MemoryStore& memory, const MemoryPolicy& policy, const RunContext& context,
                        const std::string& user_input, std::size_t payload_budget, std::string& memory_text)
{
    if (payload_budget == 0 || (policy.recall_budget_chars > 0 && policy.recall_budget_chars < payload_budget))
    {
        payload_budget = policy.recall_budget_chars;
    }

    core::MemoryQuery query;
    query.text = user_input;
    query.scopes = policy.recall_scopes;
    query.limit = policy.recall_limit;
    query.max_chars = payload_budget;
    query.call = context.call;

    std::vector<core::MemoryHit> hits;
    try
    {
        hits = memory.Recall(query);
    }
    catch (...)
    {
        // 记忆召回异常降级为空，不影响本轮。
        return;
    }

    std::string rendered;
    for (const core::MemoryHit& hit : hits)
    {
        if (hit.record.text.empty())
        {
            continue;
        }
        rendered += "[" + std::string(core::ToString(hit.record.kind)) + "] " + hit.record.text + "\n";
    }
    if (rendered.empty())
    {
        return;
    }
    if (payload_budget > 0 && rendered.size() > payload_budget)
    {
        rendered.resize(core::Utf8PrefixSize(rendered, payload_budget));
    }
    memory_text = std::move(rendered);
}

// 快照只在第一步读取。之后工具消息可能变长，历史也可能被裁剪，每步都按实际请求重新分配空间。
struct TurnInjections
{
    std::string memory;
    std::string provider;

    bool Inject(const RunnerDependencies& dependencies, const AgentProfile& profile, const RunContext& context,
                const std::string& user_input, bool first_step, std::vector<core::ChatMessage>& messages,
                std::string& error)
    {
        const bool use_memory = profile.memory_policy.enable_recall && dependencies.memory;
        if (!use_memory && !dependencies.context_provider)
        {
            return true;
        }

        const auto limit = profile.max_context_chars;
        auto used = limit == 0 ? 0 : detail::MessagesBytes(messages);
        if (const auto budget = PayloadBudget(limit, used, kMemoryTag); use_memory && budget)
        {
            if (first_step)
            {
                BuildMemoryContext(*dependencies.memory, profile.memory_policy, context, user_input, *budget, memory);
            }
            used += InjectTaggedContext(messages, kMemoryTag, memory, *budget);
        }
        if (const auto budget = PayloadBudget(limit, used, kContextTag); dependencies.context_provider && budget)
        {
            if (first_step &&
                !BuildProviderContext(*dependencies.context_provider, user_input, *budget, context, provider, error))
            {
                return false;
            }
            InjectTaggedContext(messages, kContextTag, provider, *budget);
        }
        return true;
    }
};

/// 最终回答写入对话前的可选输出契约校验。
/// 返回有值 = 本轮应失败（校验不通过或校验器异常），空 = 通过、可提交回答。
std::optional<RunOutcome> ValidateFinalAnswer(const RunnerDependencies& dependencies, const RunOutcome& result,
                                              const RunContext& context, const std::string& user_input,
                                              const std::string& content)
{
    if (!dependencies.validator)
    {
        return std::nullopt;
    }

    // 候选结果描述“如果本轮成功”的最终回答，供 Validator 判断输出契约。
    RunOutcome candidate = result;
    candidate.status = RunStatus::Completed;
    candidate.content = content;

    ValidationContext validation_context;
    validation_context.session_id = context.session_id;
    validation_context.run_id = context.run_id;
    validation_context.user_input = user_input;

    ValidationResult validation;
    try
    {
        validation = dependencies.validator->Validate(candidate, validation_context);
    }
    catch (const std::exception& error)
    {
        return Decided(result, RunStatus::Failed, RunErrorCode::InternalError,
                       std::string("validator threw: ") + error.what());
    }
    catch (...)
    {
        return Decided(result, RunStatus::Failed, RunErrorCode::InternalError, "validator threw: unknown exception");
    }

    if (validation.ok)
    {
        return std::nullopt;
    }
    return Decided(result, RunStatus::Failed, RunErrorCode::ValidationFailed,
                   "output validation failed: " + validation.Describe());
}

} // namespace

static RunOutcome RunSteps(const RunnerDependencies& dependencies, const AgentProfile& profile,
                           TurnWorkspace& workspace, const RunContext& context, const SystemNotifier& notifier,
                           const std::string& user_input, RunOutcome& result)
{
    core::Conversation& conversation = workspace.Conversation();
    const auto specs = dependencies.tools->SpecsFor(profile.tool_names);
    ToolDispatcher dispatcher(*dependencies.tools, *dependencies.tool_policy, *dependencies.tool_output_policy,
                              *dependencies.tool_scheduler, notifier, context);

    TurnInjections injections;
    for (int step = 0; step < context.budget.max_model_calls; ++step)
    {
        if (context.Interruption() != RunErrorCode::None)
        {
            return Interrupted(std::move(result), context.Interruption());
        }

        // 组装本轮请求：裁剪历史、附加工具定义与两类注入上下文。
        core::ChatRequest request;
        request.call = context.call;
        request.model = profile.model;
        request.temperature = profile.temperature;
        request.max_tokens = profile.max_tokens;
        request.tools = specs;
        request.messages = dependencies.context_policy->Prepare(conversation.messages, profile.max_context_chars);
        std::string provider_error;
        if (!injections.Inject(dependencies, profile, context, user_input, step == 0, request.messages, provider_error))
        {
            return Decided(std::move(result), RunStatus::Failed, RunErrorCode::ContextFailure,
                           "context provider failed: " + provider_error);
        }
        if (const auto interruption = context.Interruption(); interruption != RunErrorCode::None)
        {
            return Interrupted(std::move(result), interruption);
        }

        notifier.ModelRequested(request);
        if (context.Interruption() != RunErrorCode::None)
        {
            return Interrupted(std::move(result), context.Interruption());
        }
        ++result.steps;

        core::ChatResponse response;
        try
        {
            response = dependencies.model->Chat(request);
        }
        catch (const std::exception& error)
        {
            response.error = std::string("model call failed: ") + error.what();
            response.error_code = core::CallError::ModelFailure;
        }
        catch (...)
        {
            response.error = "model call failed";
            response.error_code = core::CallError::ModelFailure;
        }

        notifier.ModelResponded(response);
        if (context.Interruption() != RunErrorCode::None)
        {
            return Interrupted(std::move(result), context.Interruption());
        }

        if (!response.ok)
        {
            const auto call_code =
                response.error_code == core::CallError::None ? core::CallError::ModelFailure : response.error_code;
            const auto code = ToRunError(call_code);
            if (code == RunErrorCode::Cancelled || code == RunErrorCode::DeadlineExceeded)
            {
                return Interrupted(std::move(result), code);
            }
            return Decided(std::move(result), RunStatus::Failed, code, response.error);
        }
        if (HasIncompleteResponse(response))
        {
            return Decided(std::move(result), RunStatus::Failed, RunErrorCode::IncompleteResponse,
                           "model response incomplete: " + response.finish_reason);
        }
        if (response.tool_calls.empty())
        {
            if (response.content.empty())
            {
                return Decided(std::move(result), RunStatus::Failed, RunErrorCode::EmptyResponse,
                               "model returned empty response");
            }

            // 输出契约校验：不通过或校验器异常时不把该 assistant 消息写入对话。
            const std::optional<RunOutcome> rejected =
                ValidateFinalAnswer(dependencies, result, context, user_input, response.content);
            if (const auto interruption = context.Interruption(); interruption != RunErrorCode::None)
            {
                return Interrupted(std::move(result), interruption);
            }
            if (rejected.has_value())
            {
                return *rejected;
            }

            conversation.Append(core::ChatRole::Assistant, response.content);
            return Decided(std::move(result), RunStatus::Completed, RunErrorCode::None, {}, response.content);
        }
        if (!HasValidToolCalls(response.tool_calls))
        {
            return Decided(std::move(result), RunStatus::Failed, RunErrorCode::InvalidToolCall,
                           "invalid tool call id or name");
        }

        // 执行工具调用并把结果逐条回填对话；致命错误直接结束本轮。
        core::ChatMessage assistant;
        assistant.role = core::ChatRole::Assistant;
        assistant.content = response.content;
        assistant.tool_calls = response.tool_calls;
        conversation.Append(std::move(assistant));

        for (const auto& call : response.tool_calls)
        {
            const ToolDispatchResult dispatched = dispatcher.Execute(call, profile.tool_names, result);
            if (context.Interruption() != RunErrorCode::None)
            {
                return Interrupted(std::move(result), context.Interruption());
            }
            if (dispatched.error_code == RunErrorCode::Cancelled ||
                dispatched.error_code == RunErrorCode::DeadlineExceeded)
            {
                return Interrupted(std::move(result), dispatched.error_code);
            }
            if (IsFatalToolError(dispatched.error_code))
            {
                const auto status = dispatched.error_code == RunErrorCode::InvalidToolCall ? RunStatus::Failed
                                                                                           : RunStatus::BudgetExceeded;
                return Decided(std::move(result), status, dispatched.error_code, dispatched.result.error);
            }
            core::ChatMessage tool_message;
            tool_message.role = core::ChatRole::Tool;
            tool_message.tool_call_id = call.id;
            tool_message.content = dispatched.result.ok ? dispatched.result.content : dispatched.result.error;
            conversation.Append(std::move(tool_message));
        }
    }
    return Decided(std::move(result), RunStatus::BudgetExceeded, RunErrorCode::ModelCallLimit, "max steps exceeded");
}

namespace
{

bool HasRequiredDependencies(const RunnerDependencies& dependencies)
{
    return dependencies.model && dependencies.tools && dependencies.tool_policy && dependencies.context_policy &&
           dependencies.tool_output_policy && dependencies.tool_scheduler && dependencies.systems;
}

} // namespace

AgentRunner::AgentRunner(RunnerDependencies dependencies)
    : m_dependencies(std::move(dependencies))
{
    if (!HasRequiredDependencies(m_dependencies))
    {
        throw std::invalid_argument("runner requires explicit model, tools, policies, scheduler and systems");
    }

    // Snapshot registration so later host edits cannot change an active executor's capabilities.
    m_dependencies.tools = std::make_shared<ToolRegistry>(*m_dependencies.tools);
}

std::optional<std::string> AgentRunner::ValidationError(const AgentProfile& profile) const
{
    const CompositionValidation validation = ValidateComposition(m_dependencies, profile);
    if (validation.Ok())
    {
        return std::nullopt;
    }
    return validation.Describe();
}

std::shared_ptr<core::SystemRegistry> AgentRunner::SystemRegistry() const
{
    return m_dependencies.systems;
}

std::shared_ptr<core::Summarizer> AgentRunner::Summarizer() const
{
    return m_dependencies.summarizer;
}

RunOutcome AgentRunner::RunTurn(const AgentProfile& profile, TurnWorkspace& workspace, const std::string& user_input,
                                const RunContext& context)
{
    RunOutcome outcome;
    SystemNotifier notifier(*m_dependencies.systems);

    try
    {
        if (user_input.empty())
        {
            outcome = {RunStatus::Failed, RunErrorCode::InvalidInput, "empty input"};
        }
        else if (profile.max_steps <= 0)
        {
            outcome = {RunStatus::Failed, RunErrorCode::InvalidConfiguration, "max_steps must be positive"};
        }
        else if (context.Interruption() != RunErrorCode::None)
        {
            outcome = Interrupted(RunOutcome{}, context.Interruption());
        }
        else if (context.session_id.empty() || context.run_id.empty())
        {
            outcome = {RunStatus::Failed, RunErrorCode::InvalidConfiguration, "run and session ids are required"};
        }
        else
        {
            const CompositionValidation validation = ValidateComposition(m_dependencies, profile);
            if (!validation.Ok())
            {
                outcome = {RunStatus::Failed, RunErrorCode::InvalidConfiguration, validation.Describe()};
            }
            else
            {
                outcome = RunSteps(m_dependencies, profile, workspace, context, notifier, user_input, outcome);
            }
        }
    }
    catch (const std::exception& error)
    {
        outcome.status = RunStatus::Failed;
        outcome.error_code = RunErrorCode::InternalError;
        outcome.error = std::string("unhandled exception: ") + error.what();
    }
    catch (...)
    {
        outcome.status = RunStatus::Failed;
        outcome.error_code = RunErrorCode::InternalError;
        outcome.error = "unhandled unknown exception";
    }

    return outcome;
}

} // namespace agent::runtime
