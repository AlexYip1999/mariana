#include "evaluation.h"

#include <fstream>
#include <limits>
#include <set>
#include <sstream>
#include <stdexcept>
#include <utility>

#include <nlohmann/json.hpp>

#include "eval_text.h"

namespace agent::eval
{
namespace
{

constexpr const char* kDefaultMemoryScopeKind = "cli";
constexpr const char* kDefaultMemoryScopeId = "default";

/// 任务 JSON 格式错误；LoadTasks 捕获后统一转成可读错误。
class TaskFormatError final : public std::runtime_error
{
  public:
    explicit TaskFormatError(const std::string& message)
        : std::runtime_error(message)
    {}
};

constexpr runtime::RunStatus kRunStatuses[] = {
    runtime::RunStatus::Completed,      runtime::RunStatus::Cancelled, runtime::RunStatus::Failed,
    runtime::RunStatus::BudgetExceeded, runtime::RunStatus::Busy,
};

constexpr runtime::RunErrorCode kRunErrorCodes[] = {
    runtime::RunErrorCode::None,
    runtime::RunErrorCode::Cancelled,
    runtime::RunErrorCode::DeadlineExceeded,
    runtime::RunErrorCode::InvalidInput,
    runtime::RunErrorCode::InvalidConfiguration,
    runtime::RunErrorCode::Busy,
    runtime::RunErrorCode::ModelCallLimit,
    runtime::RunErrorCode::ToolCallLimit,
    runtime::RunErrorCode::ToolOutputLimit,
    runtime::RunErrorCode::ModelFailure,
    runtime::RunErrorCode::IncompleteResponse,
    runtime::RunErrorCode::EmptyResponse,
    runtime::RunErrorCode::ToolDenied,
    runtime::RunErrorCode::ToolFailure,
    runtime::RunErrorCode::InvalidToolCall,
    runtime::RunErrorCode::ContextFailure,
    runtime::RunErrorCode::InternalError,
    runtime::RunErrorCode::ValidationFailed,
};

constexpr core::CallError kCallErrors[] = {
    core::CallError::None,         core::CallError::Cancelled,   core::CallError::DeadlineExceeded,
    core::CallError::ModelFailure, core::CallError::ToolFailure,
};

constexpr core::MemoryKind kMemoryKinds[] = {
    core::MemoryKind::Fact,       core::MemoryKind::Event,        core::MemoryKind::Episode,
    core::MemoryKind::Preference, core::MemoryKind::Relationship, core::MemoryKind::Goal,
};

bool ParseRunStatusName(const std::string& text, runtime::RunStatus& value)
{
    for (const runtime::RunStatus candidate : kRunStatuses)
    {
        if (text == runtime::ToString(candidate))
        {
            value = candidate;
            return true;
        }
    }
    return false;
}

bool ParseRunErrorCodeName(const std::string& text, runtime::RunErrorCode& value)
{
    for (const runtime::RunErrorCode candidate : kRunErrorCodes)
    {
        if (text == runtime::ToString(candidate))
        {
            value = candidate;
            return true;
        }
    }
    return false;
}

bool ParseCallErrorName(const std::string& text, core::CallError& value)
{
    for (const core::CallError candidate : kCallErrors)
    {
        if (text == core::ToString(candidate))
        {
            value = candidate;
            return true;
        }
    }
    return false;
}

bool ParseMemoryKindName(const std::string& text, core::MemoryKind& value)
{
    for (const core::MemoryKind candidate : kMemoryKinds)
    {
        if (text == core::ToString(candidate))
        {
            value = candidate;
            return true;
        }
    }
    return false;
}

bool IsJsonInteger(const nlohmann::json& value)
{
    return value.is_number_integer() || value.is_number_unsigned();
}

bool HasInvertedStepRange(const std::optional<int>& min_steps, const std::optional<int>& max_steps)
{
    return min_steps && max_steps && *min_steps > *max_steps;
}

bool HasTasksArray(const nlohmann::json& document)
{
    return document.is_object() && document.contains("tasks") && document.at("tasks").is_array();
}

std::string RequireString(const std::string& where, const nlohmann::json& object, const char* key)
{
    if (!object.contains(key))
    {
        throw TaskFormatError(where + "missing required field: " + key);
    }
    const nlohmann::json& value = object.at(key);
    if (!value.is_string())
    {
        throw TaskFormatError(where + "field must be a string: " + key);
    }
    return value.get<std::string>();
}

std::string ReadOptionalString(const std::string& where, const nlohmann::json& object, const char* key,
                               std::string fallback)
{
    if (!object.contains(key) || object.at(key).is_null())
    {
        return fallback;
    }
    const nlohmann::json& value = object.at(key);
    if (!value.is_string())
    {
        throw TaskFormatError(where + "field must be a string: " + key);
    }
    return value.get<std::string>();
}

std::int64_t ReadOptionalInteger(const std::string& where, const nlohmann::json& object, const char* key,
                                 std::int64_t fallback)
{
    if (!object.contains(key) || object.at(key).is_null())
    {
        return fallback;
    }
    const nlohmann::json& value = object.at(key);
    if (!IsJsonInteger(value))
    {
        throw TaskFormatError(where + "field must be an integer: " + key);
    }
    return value.get<std::int64_t>();
}

std::optional<int> ReadOptionalInt(const std::string& where, const nlohmann::json& object, const char* key)
{
    if (!object.contains(key) || object.at(key).is_null())
    {
        return std::nullopt;
    }
    const std::int64_t parsed = ReadOptionalInteger(where, object, key, 0);
    if (parsed < std::numeric_limits<int>::min() || parsed > std::numeric_limits<int>::max())
    {
        throw TaskFormatError(where + "field is out of range: " + key);
    }
    return static_cast<int>(parsed);
}

std::size_t ReadOptionalSize(const std::string& where, const nlohmann::json& object, const char* key,
                             std::size_t fallback)
{
    if (!object.contains(key) || object.at(key).is_null())
    {
        return fallback;
    }
    const std::int64_t parsed = ReadOptionalInteger(where, object, key, 0);
    if (parsed < 0)
    {
        throw TaskFormatError(where + "field must not be negative: " + key);
    }
    return static_cast<std::size_t>(parsed);
}

bool ReadOptionalBool(const std::string& where, const nlohmann::json& object, const char* key, bool fallback)
{
    if (!object.contains(key) || object.at(key).is_null())
    {
        return fallback;
    }
    const nlohmann::json& value = object.at(key);
    if (!value.is_boolean())
    {
        throw TaskFormatError(where + "field must be a boolean: " + key);
    }
    return value.get<bool>();
}

double ReadOptionalDouble(const std::string& where, const nlohmann::json& object, const char* key, double fallback)
{
    if (!object.contains(key) || object.at(key).is_null())
    {
        return fallback;
    }
    const nlohmann::json& value = object.at(key);
    if (!value.is_number())
    {
        throw TaskFormatError(where + "field must be a number: " + key);
    }
    return value.get<double>();
}

std::vector<std::string> ReadStringArray(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_array())
    {
        throw TaskFormatError(where + "must be an array");
    }
    std::vector<std::string> result;
    result.reserve(value.size());
    std::size_t index = 0;
    for (const nlohmann::json& item : value)
    {
        if (!item.is_string())
        {
            throw TaskFormatError(where + "element #" + std::to_string(index) + " must be a string");
        }
        result.push_back(item.get<std::string>());
        ++index;
    }
    return result;
}

std::vector<bool> ReadBoolArray(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_array())
    {
        throw TaskFormatError(where + "must be an array");
    }
    std::vector<bool> result;
    result.reserve(value.size());
    std::size_t index = 0;
    for (const nlohmann::json& item : value)
    {
        if (!item.is_boolean())
        {
            throw TaskFormatError(where + "element #" + std::to_string(index) + " must be a boolean");
        }
        result.push_back(item.get<bool>());
        ++index;
    }
    return result;
}

core::MemoryScope ParseMemoryScope(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_object())
    {
        throw TaskFormatError(where + "must be an object");
    }
    core::MemoryScope scope;
    scope.kind = ReadOptionalString(where, value, "kind", kDefaultMemoryScopeKind);
    scope.id = ReadOptionalString(where, value, "id", kDefaultMemoryScopeId);
    return scope;
}

core::MemoryRecord ParseMemoryRecord(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_object())
    {
        throw TaskFormatError(where + "seed must be an object");
    }

    core::MemoryRecord record;
    record.id = RequireString(where, value, "id");
    const std::string kind_name = ReadOptionalString(where, value, "kind", core::ToString(core::MemoryKind::Fact));
    if (!ParseMemoryKindName(kind_name, record.kind))
    {
        throw TaskFormatError(where + "unknown memory kind: " + kind_name);
    }
    record.text = RequireString(where, value, "text");

    // 可选字段：标签、排序权重、作用域与时间
    if (value.contains("tags"))
    {
        record.tags = ReadStringArray(where + "tags: ", value.at("tags"));
    }
    record.importance = ReadOptionalDouble(where, value, "importance", record.importance);
    record.confidence = ReadOptionalDouble(where, value, "confidence", record.confidence);
    if (value.contains("scope"))
    {
        record.scope = ParseMemoryScope(where + "scope: ", value.at("scope"));
    }
    else
    {
        record.scope.kind = kDefaultMemoryScopeKind;
        record.scope.id = kDefaultMemoryScopeId;
    }
    record.payload_json = ReadOptionalString(where, value, "payload_json", "");
    record.created_at = ReadOptionalInteger(where, value, "created_at", 0);
    record.updated_at = ReadOptionalInteger(where, value, "updated_at", 0);
    return record;
}

std::vector<core::MemoryRecord> ParseMemorySeeds(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_array())
    {
        throw TaskFormatError(where + "must be an array");
    }
    std::vector<core::MemoryRecord> records;
    records.reserve(value.size());
    std::size_t index = 0;
    for (const nlohmann::json& item : value)
    {
        records.push_back(ParseMemoryRecord(where + "[" + std::to_string(index) + "]: ", item));
        ++index;
    }
    return records;
}

core::ChatUsage ParseUsage(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_object())
    {
        throw TaskFormatError(where + "usage must be an object");
    }
    core::ChatUsage usage;
    usage.prompt_tokens = ReadOptionalInteger(where, value, "prompt_tokens", 0);
    usage.completion_tokens = ReadOptionalInteger(where, value, "completion_tokens", 0);
    usage.total_tokens =
        ReadOptionalInteger(where, value, "total_tokens", usage.prompt_tokens + usage.completion_tokens);
    return usage;
}

std::vector<core::ToolCall> ParseToolCalls(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_array())
    {
        throw TaskFormatError(where + "tool_calls must be an array");
    }

    std::vector<core::ToolCall> calls;
    calls.reserve(value.size());
    std::size_t index = 0;

    for (const nlohmann::json& item : value)
    {
        const std::string call_where = where + "[" + std::to_string(index) + "]: ";
        if (!item.is_object())
        {
            throw TaskFormatError(call_where + "tool call must be an object");
        }
        core::ToolCall call;
        call.id = RequireString(call_where, item, "id");
        call.name = RequireString(call_where, item, "name");
        if (!item.contains("arguments"))
        {
            throw TaskFormatError(call_where + "missing required field: arguments");
        }
        const nlohmann::json& arguments = item.at("arguments");
        if (arguments.is_string())
        {
            call.arguments_json = arguments.get<std::string>();
        }
        else if (arguments.is_object() || arguments.is_array())
        {
            call.arguments_json = arguments.dump();
        }
        else
        {
            throw TaskFormatError(call_where + "arguments must be a string or a JSON object");
        }
        calls.push_back(std::move(call));
        ++index;
    }
    return calls;
}

core::ChatResponse ParseScriptResponse(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_object())
    {
        throw TaskFormatError(where + "response must be an object");
    }

    core::ChatResponse response;
    response.ok = ReadOptionalBool(where, value, "ok", true);
    response.content = ReadOptionalString(where, value, "content", "");
    response.finish_reason = ReadOptionalString(where, value, "finish_reason", "stop");
    response.error = ReadOptionalString(where, value, "error", "");
    const std::string error_code_name =
        ReadOptionalString(where, value, "error_code", core::ToString(core::CallError::None));
    if (!ParseCallErrorName(error_code_name, response.error_code))
    {
        throw TaskFormatError(where + "unknown error_code: " + error_code_name);
    }

    // 可选字段：用量与工具调用
    if (value.contains("usage"))
    {
        response.usage = ParseUsage(where + "usage: ", value.at("usage"));
    }
    if (value.contains("tool_calls"))
    {
        response.tool_calls = ParseToolCalls(where + "tool_calls: ", value.at("tool_calls"));
    }
    return response;
}

std::vector<core::ChatResponse> ParseScript(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_array())
    {
        throw TaskFormatError(where + "script must be an array");
    }
    std::vector<core::ChatResponse> responses;
    responses.reserve(value.size());
    std::size_t index = 0;
    for (const nlohmann::json& item : value)
    {
        responses.push_back(ParseScriptResponse(where + "[" + std::to_string(index) + "]: ", item));
        ++index;
    }
    return responses;
}

TaskExpectation ParseExpectation(const std::string& where, const nlohmann::json& value)
{
    if (!value.is_object())
    {
        throw TaskFormatError(where + "expect must be an object");
    }

    TaskExpectation expectation;
    const std::string status_name = RequireString(where, value, "status");
    if (!ParseRunStatusName(status_name, expectation.status))
    {
        throw TaskFormatError(where + "unknown status: " + status_name);
    }
    const std::string error_code_name = RequireString(where, value, "error_code");
    if (!ParseRunErrorCodeName(error_code_name, expectation.error_code))
    {
        throw TaskFormatError(where + "unknown error_code: " + error_code_name);
    }

    // 可选约束：步数范围、工具轨迹、最终回答与召回注入
    expectation.min_steps = ReadOptionalInt(where, value, "min_steps");
    expectation.max_steps = ReadOptionalInt(where, value, "max_steps");
    if (HasInvertedStepRange(expectation.min_steps, expectation.max_steps))
    {
        throw TaskFormatError(where + "min_steps must not exceed max_steps");
    }
    if (value.contains("tools"))
    {
        expectation.tool_names = ReadStringArray(where + "tools: ", value.at("tools"));
    }
    if (value.contains("tool_results_ok"))
    {
        expectation.tool_results_ok = ReadBoolArray(where + "tool_results_ok: ", value.at("tool_results_ok"));
    }
    if (value.contains("content_contains"))
    {
        expectation.content_contains = RequireString(where, value, "content_contains");
    }
    if (value.contains("request_contains"))
    {
        expectation.request_contains = RequireString(where, value, "request_contains");
    }
    return expectation;
}

void ParseTask(const nlohmann::json& value, std::size_t index, EvalTask& task)
{
    const std::string position = "task #" + std::to_string(index);
    if (!value.is_object())
    {
        throw TaskFormatError(position + " must be an object");
    }

    task.id = RequireString(position + ": ", value, "id");
    const std::string where = "task \"" + task.id + "\": ";
    task.kind = RequireString(where, value, "kind");
    task.description = ReadOptionalString(where, value, "description", "");
    task.input = RequireString(where, value, "input");
    if (value.contains("follow_up_inputs"))
    {
        task.follow_up_inputs = ReadStringArray(where + "follow_up_inputs: ", value.at("follow_up_inputs"));
    }
    task.system_prompt = ReadOptionalString(where, value, "system_prompt", kDefaultSystemPrompt);

    // 执行预算：max_steps 必须为正
    task.max_steps = ReadOptionalInt(where, value, "max_steps").value_or(kDefaultMaxSteps);
    if (task.max_steps <= 0)
    {
        throw TaskFormatError(where + "max_steps must be positive");
    }
    task.max_tool_calls = ReadOptionalSize(where, value, "max_tool_calls", kDefaultMaxToolCalls);
    task.max_tool_output_bytes = ReadOptionalSize(where, value, "max_tool_output_bytes", kDefaultMaxToolOutputBytes);

    // 长期记忆种子、mock 脚本（可选）与期望（必填）
    if (value.contains("memory"))
    {
        task.memory = ParseMemorySeeds(where + "memory: ", value.at("memory"));
    }
    if (value.contains("script"))
    {
        task.script = ParseScript(where + "script", value.at("script"));
    }
    if (!value.contains("expect"))
    {
        throw TaskFormatError(where + "missing required field: expect");
    }
    task.expect = ParseExpectation(where, value.at("expect"));
}

const nlohmann::json* FindTaskList(const nlohmann::json& document)
{
    if (document.is_array())
    {
        return &document;
    }
    if (HasTasksArray(document))
    {
        return &document.at("tasks");
    }
    return nullptr;
}

bool ReadTextFile(const std::filesystem::path& path, std::string& text, std::string& error)
{
    std::ifstream file(path, std::ios::binary);
    if (!file)
    {
        error = "cannot open file: " + PathText(path);
        return false;
    }
    std::ostringstream buffer;
    buffer << file.rdbuf();
    if (file.bad())
    {
        error = "cannot read file: " + PathText(path);
        return false;
    }
    text = buffer.str();
    return true;
}

} // namespace

bool LoadTasks(const std::filesystem::path& path, std::vector<EvalTask>& tasks, std::string& error)
{
    std::string text;
    if (!ReadTextFile(path, text, error))
    {
        return false;
    }

    // 解析 JSON 并定位任务数组
    nlohmann::json document;
    try
    {
        document = nlohmann::json::parse(text);
    }
    catch (const nlohmann::json::exception& parse_error)
    {
        error = "invalid JSON in " + PathText(path) + ": " + parse_error.what();
        return false;
    }
    const nlohmann::json* task_list = FindTaskList(document);
    if (task_list == nullptr)
    {
        error = "tasks file must be a JSON array or an object with a \"tasks\" array: " + PathText(path);
        return false;
    }

    tasks.clear();
    std::size_t index = 0;
    for (const nlohmann::json& item : *task_list)
    {
        EvalTask task;
        try
        {
            ParseTask(item, index, task);
        }
        catch (const TaskFormatError& task_error)
        {
            error = task_error.what();
            return false;
        }
        tasks.push_back(std::move(task));
        ++index;
    }

    // 后置校验：任务非空且 id 唯一
    if (tasks.empty())
    {
        error = "no tasks found in " + PathText(path);
        return false;
    }
    std::set<std::string> seen_ids;
    for (const EvalTask& task : tasks)
    {
        if (!seen_ids.insert(task.id).second)
        {
            error = "duplicate task id: " + task.id;
            return false;
        }
    }
    return true;
}

} // namespace agent::eval
