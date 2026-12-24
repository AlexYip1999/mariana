#include "agent/plugins/tools/search_text_tool.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cwchar>
#include <exception>
#include <filesystem>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "agent/core/utf8.h"
#include "agent/plugins/tools/read_file_tool.h"

namespace agent::plugins::tools
{

namespace
{

core::ToolResult MakeError(std::string message)
{
    core::ToolResult result;
    result.ok = false;
    result.error = std::move(message);
    return result;
}

std::filesystem::path Utf8Path(const std::string& text)
{
#if defined(_WIN32)
    const std::u8string utf8(reinterpret_cast<const char8_t*>(text.data()), text.size());
    return std::filesystem::path(utf8);
#else
    return std::filesystem::path(text);
#endif
}

std::string Utf8String(const std::filesystem::path& path)
{
    const std::u8string utf8 = path.generic_u8string();
    return std::string(utf8.begin(), utf8.end());
}

bool TryUtf8String(const std::filesystem::path& path, std::string& text)
{
    try
    {
        text = Utf8String(path);
    }
    catch (const std::exception&)
    {
        return false;
    }
    return true;
}

bool IsSearchTextArgument(const std::string& key)
{
    return key == "query" || key == "path" || key == "max_results";
}

bool IsNegativeJsonInteger(const nlohmann::json& value)
{
    return !value.is_number_unsigned() && value.get<std::int64_t>() < 0;
}

// 无效路径、二进制文件和超限文件不消耗正文扫描名额，但遍历与尝试读取也要有界。
constexpr std::size_t MaxEntries = 16384;
constexpr std::size_t MaxCandidates = 4096;
constexpr std::size_t MaxOutputBytes = 256 * 1024;

bool Excluded(const std::filesystem::path& path, const std::vector<std::filesystem::path>& exclusions)
{
    for (const auto& root : exclusions)
    {
        const auto& name = path.native();
        const auto& prefix = root.native();
        if (name.size() < prefix.size() ||
            (name.size() > prefix.size() && name[prefix.size()] != std::filesystem::path::preferred_separator))
        {
            continue;
        }
#if defined(_WIN32)
        if (_wcsnicmp(name.c_str(), prefix.c_str(), prefix.size()) == 0)
#else
        if (name.starts_with(prefix))
#endif
        {
            return true;
        }
    }
    return false;
}

core::ToolResult Interrupted(const core::CallContext& context)
{
    auto result = MakeError("search_text interrupted");
    result.error_code = context.Interruption();
    return result;
}

/// 解析并校验 workspace 相对路径；拒绝绝对路径、越界路径与敏感路径。
bool ResolveWorkspacePath(const WorkspacePathPolicy& policy, const std::string& relative_path,
                          std::filesystem::path& resolved, std::string& error)
{
    error.clear();
    if (relative_path.empty() || relative_path.find('\0') != std::string::npos)
    {
        error = "path must not be empty or contain NUL";
        return false;
    }

    std::filesystem::path relative;
    try
    {
        relative = Utf8Path(relative_path);
    }
    catch (const std::exception&)
    {
        error = "invalid UTF-8 path";
        return false;
    }

    if (relative.has_root_path())
    {
        error = "absolute paths are not allowed";
        return false;
    }
    if (!policy.IsValid())
    {
        error = "cannot resolve workspace";
        return false;
    }

    std::error_code resolve_error;
    resolved = std::filesystem::weakly_canonical(policy.Root() / relative, resolve_error);
    if (resolve_error)
    {
        error = "cannot resolve path: " + relative_path;
        return false;
    }

    // workspace root 自身的 lexically_relative 为空，需单独放行。
    if (resolved != policy.Root() && !policy.IsWithinWorkspace(resolved))
    {
        error = "path escapes workspace";
        return false;
    }
    if (policy.IsSensitive(resolved.lexically_relative(policy.Root())))
    {
        error = "sensitive path is not readable";
        return false;
    }
    return true;
}

bool CollectTargets(const std::filesystem::path& start, const WorkspacePathPolicy& policy,
                    const std::vector<std::filesystem::path>& exclusions, const core::CallContext& context,
                    std::vector<std::string>& targets, bool& truncated, std::string& error)
{
    targets.clear();
    std::error_code status_error;
    const std::filesystem::file_status start_status = std::filesystem::status(start, status_error);
    if (status_error)
    {
        // 不存在的路径也可能以 error_code 报告（如 Windows 的 no_such_file_or_directory）。
        if (status_error == std::errc::no_such_file_or_directory)
        {
            error = "path not found";
            return false;
        }
        error = "cannot inspect path";
        return false;
    }
    if (start_status.type() == std::filesystem::file_type::not_found)
    {
        error = "path not found";
        return false;
    }

    if (std::filesystem::is_regular_file(start_status))
    {
        std::string relative;
        if (!TryUtf8String(start.lexically_relative(policy.Root()), relative))
        {
            error = "invalid UTF-8 path";
            return false;
        }
        targets.push_back(std::move(relative));
        return true;
    }
    if (!std::filesystem::is_directory(start_status))
    {
        error = "path is not a file or directory";
        return false;
    }

    try
    {
        const std::filesystem::directory_options options = std::filesystem::directory_options::skip_permission_denied;
        std::size_t visited = 0;
        for (std::filesystem::recursive_directory_iterator it(start, options), end; it != end; ++it)
        {
            if (context.Interruption() != core::CallError::None)
            {
                return false;
            }
            if (++visited > MaxEntries || targets.size() >= MaxCandidates)
            {
                truncated = true;
                break;
            }
            const auto& entry = *it;
            std::error_code entry_error;
            const std::filesystem::file_status entry_status = entry.symlink_status(entry_error);
            const auto relative = entry.path().lexically_relative(policy.Root());
            if (entry_error || std::filesystem::is_symlink(entry_status) || policy.IsSensitive(relative) ||
                Excluded(entry.path(), exclusions))
            {
                it.disable_recursion_pending();
                continue;
            }
            if (std::filesystem::is_directory(entry_status))
            {
                // 只剪枝自动遍历遇到的目录。用户仍能指定 build 或 node_modules 作为搜索起点。
                const auto name = entry.path().filename();
                if (relative == "build" || name == "node_modules" || name == "CMakeFiles")
                {
                    it.disable_recursion_pending();
                    continue;
                }
                const auto canonical = std::filesystem::weakly_canonical(entry.path(), entry_error);
                if (entry_error || !policy.IsWithinWorkspace(canonical) || Excluded(canonical, exclusions) ||
                    policy.IsSensitive(canonical.lexically_relative(policy.Root())) || canonical != entry.path())
                {
                    it.disable_recursion_pending();
                }
                continue;
            }
            if (!std::filesystem::is_regular_file(entry_status))
            {
                continue;
            }

            std::string relative_text;
            if (!TryUtf8String(relative, relative_text))
            {
                continue;
            }
            targets.push_back(std::move(relative_text));
        }
    }
    catch (const std::exception&)
    {
        error = "cannot scan directory";
        return false;
    }

    std::sort(targets.begin(), targets.end());
    return true;
}

struct Matches
{
    std::string output;
    std::size_t count = 0;

    bool Scan(const std::string& path, std::string_view content, const std::string& query, std::size_t max_results,
              const core::CallContext& context)
    {
        std::size_t line_number = 0;
        while (!content.empty())
        {
            if ((line_number++ % 128) == 0 && context.Interruption() != core::CallError::None)
            {
                return false;
            }
            const auto end = content.find('\n');
            auto line = content.substr(0, end);
            content.remove_prefix(end == std::string_view::npos ? content.size() : end + 1);
            if (line.ends_with('\r'))
            {
                line.remove_suffix(1);
            }
            if (line.find(query) == std::string_view::npos)
            {
                continue;
            }
            if (count == max_results)
            {
                return false;
            }

            const auto prefix = path + ":" + std::to_string(line_number) + ": ";
            // 保留截断提示及分隔符的空间，长行只在 UTF-8 字符边界截断。
            constexpr std::size_t reserve = 32;
            if (output.size() + prefix.size() + reserve >= MaxOutputBytes)
            {
                return false;
            }
            if (count++)
            {
                output.push_back('\n');
            }
            output += prefix;
            const auto bytes = core::Utf8PrefixSize(line, MaxOutputBytes - output.size() - reserve);
            output.append(line.substr(0, bytes));
            if (bytes < line.size())
            {
                return false;
            }
        }
        return true;
    }

    void Truncate(const char* note)
    {
        if (!output.empty())
        {
            output.push_back('\n');
        }
        output += note;
    }
};

} // namespace

SearchTextTool::SearchTextTool(std::filesystem::path workspace_root, std::size_t max_file_bytes,
                               std::size_t max_results, std::size_t max_files)
    : m_policy(std::move(workspace_root))
    , m_max_file_bytes(max_file_bytes)
    , m_max_results(max_results)
    , m_max_files(max_files)
{}

SearchTextTool::SearchTextTool(std::filesystem::path workspace_root,
                               const std::vector<std::filesystem::path>& exclusions)
    : SearchTextTool(std::move(workspace_root))
{
    for (const auto& path : exclusions)
    {
        if (!path.empty())
        {
            m_exclusions.push_back(std::filesystem::weakly_canonical(std::filesystem::absolute(path)));
        }
    }
}

std::string SearchTextTool::Name() const
{
    return "search_text";
}

std::string SearchTextTool::Description() const
{
    return "Search text files inside the workspace.";
}

std::string SearchTextTool::ParametersJson() const
{
    return R"({"type":"object","properties":{"query":{"type":"string","description":"Case-sensitive substring to search for."},"path":{"type":"string","description":"Workspace-relative file or directory; defaults to the workspace root."},"max_results":{"type":"integer","minimum":1,"description":"Maximum matched lines to return; defaults to 50."}},"required":["query"],"additionalProperties":false})";
}

core::ToolResult SearchTextTool::Execute(const std::string& arguments_json, const core::CallContext& context)
{
    if (context.Interruption() != core::CallError::None)
    {
        return Interrupted(context);
    }

    nlohmann::json arguments;
    try
    {
        arguments = nlohmann::json::parse(arguments_json);
    }
    catch (const nlohmann::json::exception& error)
    {
        return MakeError(std::string("invalid arguments JSON: ") + error.what());
    }

    if (!arguments.is_object())
    {
        return MakeError("search_text arguments must be a JSON object");
    }
    for (const auto& item : arguments.items())
    {
        if (!IsSearchTextArgument(item.key()))
        {
            return MakeError("unknown argument: " + item.key());
        }
    }

    if (!arguments.contains("query") || !arguments["query"].is_string())
    {
        return MakeError("search_text requires a string query");
    }
    const std::string query = arguments["query"].get<std::string>();
    if (query.empty())
    {
        return MakeError("query must not be empty");
    }

    std::string relative_path = ".";
    if (arguments.contains("path"))
    {
        if (!arguments["path"].is_string())
        {
            return MakeError("search_text path must be a string");
        }
        relative_path = arguments["path"].get<std::string>();
    }

    std::size_t max_results = m_max_results;
    if (arguments.contains("max_results"))
    {
        const nlohmann::json& value = arguments["max_results"];
        if (!value.is_number_integer())
        {
            return MakeError("max_results must be a positive integer");
        }
        if (IsNegativeJsonInteger(value) || value.get<std::uint64_t>() == 0)
        {
            return MakeError("max_results must be a positive integer");
        }
        max_results = static_cast<std::size_t>(std::min<std::uint64_t>(max_results, value.get<std::uint64_t>()));
    }

    std::filesystem::path start;
    std::string path_error;
    if (!ResolveWorkspacePath(m_policy, relative_path, start, path_error))
    {
        return MakeError(std::move(path_error));
    }

    if (Excluded(start, m_exclusions))
    {
        return MakeError("path excluded from search");
    }
    std::vector<std::string> targets;
    std::string collect_error;
    bool scan_truncated = false;
    if (!CollectTargets(start, m_policy, m_exclusions, context, targets, scan_truncated, collect_error))
    {
        return context.Interruption() == core::CallError::None ? MakeError(collect_error + ": " + relative_path)
                                                               : Interrupted(context);
    }

    ReadFileTool reader(m_policy.Root(), m_max_file_bytes);
    Matches matches;
    std::size_t scanned_files = 0;
    for (const auto& target : targets)
    {
        if (context.Interruption() != core::CallError::None)
        {
            return Interrupted(context);
        }
        if (scanned_files >= m_max_files)
        {
            scan_truncated = true;
            break;
        }
        const auto file = reader.ExecuteRead(target);
        if (!file.ok)
        {
            continue;
        }
        ++scanned_files;
        if (!matches.Scan(target, file.content, query, max_results, context))
        {
            matches.Truncate("... (results truncated)");
            scan_truncated = false;
            break;
        }
    }
    if (context.Interruption() != core::CallError::None)
    {
        return Interrupted(context);
    }
    if (scan_truncated)
    {
        matches.Truncate("... (scan truncated)");
    }
    core::ToolResult result;
    result.content = std::move(matches.output);
    return result;
}

} // namespace agent::plugins::tools
