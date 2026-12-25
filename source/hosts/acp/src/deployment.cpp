#include "agent/hosts/acp/deployment.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdlib>
#include <fstream>
#include <stdexcept>

#include <nlohmann/json.hpp>

#include "agent/connectors/acp_endpoint.h"
#include "agent/runtime/execution_id.h"

namespace agent::hosts::acp
{
namespace
{
using namespace agent::connectors;
using namespace agent::orchestration;
namespace fs = std::filesystem;
using Json = nlohmann::json;

AcpEngine Engine(const std::string& name)
{
    if (name == "codex")
    {
        return AcpEngine::Codex;
    }
    if (name == "claude-code")
    {
        return AcpEngine::ClaudeCode;
    }
    if (name == "dsh")
    {
        return AcpEngine::Dsh;
    }
    throw std::invalid_argument("expected codex, claude-code or dsh");
}

// 只传递文本，不把宿主所在的项目目录交给外部引擎。
struct Scratch
{
    const fs::path root = fs::canonical(fs::temp_directory_path()) / ("mariana-" + runtime::ExecutionId::NewRun());

    Scratch()
    {
        if (!fs::create_directory(root))
        {
            throw std::runtime_error("could not create a private working directory");
        }
    }

    Scratch(const Scratch&) = delete;
    Scratch& operator=(const Scratch&) = delete;

    ~Scratch()
    {
        std::error_code ignored;
        fs::remove(root, ignored);
    }
};

AcpConfig Settings(AcpEngine engine, const Scratch& directory, const std::string& instructions,
                   bool native_team = false, const std::string& model = std::string(),
                   const NativeProgress& progress = NativeProgress(),
                   std::shared_ptr<std::atomic<bool>> session_pressure = nullptr)
{
    const auto* node = _wgetenv(L"MARIANA_NODE");
    if (!node || !fs::path(node).is_absolute())
    {
        throw std::invalid_argument("set MARIANA_NODE to an absolute path to node.exe");
    }
    std::wstring path(32768, L'\0');
    const auto length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    if (length == 0 || length >= path.size())
    {
        throw std::runtime_error("cannot locate host executable");
    }
    path.resize(length);
    const auto bridge = fs::path(path).parent_path() / "acp" / "bridge.mjs";
    return {
        engine,   fs::canonical(node),        fs::canonical(bridge), directory.root, instructions, native_team, model,
        progress, std::move(session_pressure)};
}

class Member final : public AgentEndpoint
{
  public:
    Member(AcpEngine engine, const std::string& instructions, bool native_team, const std::string& model,
           const NativeProgress& progress, std::shared_ptr<std::atomic<bool>> session_pressure)
        : m_endpoint(MakeAcpEndpoint(
              Settings(engine, m_directory, instructions, native_team, model, progress, std::move(session_pressure))))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        return m_endpoint->Execute(request);
    }

  private:
    // World 的在途任务仍持有端点。让目录随端点一起销毁，避免团队退出时提前清理。
    Scratch m_directory;
    std::unique_ptr<AgentEndpoint> m_endpoint;
};

} // namespace

Deployment LoadDeployment(const std::filesystem::path& file)
{
    std::ifstream stream(file, std::ios::binary);
    if (!stream)
    {
        throw std::invalid_argument("cannot open ACP team file");
    }

    // JSON 对象会覆盖同名字段，解析时另计字段数，避免无意间选择了另一个引擎。
    std::size_t fields = 0;
    const auto count = [&](int, Json::parse_event_t event, Json&)
    {
        if (event == Json::parse_event_t::key)
        {
            ++fields;
        }
        return true;
    };
    const auto mapping = Json::parse(stream, count, false);
    if (!mapping.is_object() || fields != 4 || mapping.size() != 4 || !mapping.contains("schema_version") ||
        !mapping["schema_version"].is_number_integer() || mapping["schema_version"] != 1)
    {
        throw std::invalid_argument("expected a version 1 ACP team file");
    }

    Deployment deployment;
    const char* roles[] = {"qa", "lead", "builder"};
    for (const char* role : roles)
    {
        if (!mapping.contains(role) || !mapping[role].is_string())
        {
            throw std::invalid_argument("expected qa, lead and builder engine names");
        }
        const auto& engine = mapping[role].get_ref<const std::string&>();
        Engine(engine);
        deployment.engines.emplace(role, engine);
    }
    return deployment;
}

std::unique_ptr<AgentEndpoint> MakeMember(const std::string& engine, const std::string& instructions, bool native_team,
                                          const std::string& model, const NativeProgress& progress,
                                          std::shared_ptr<std::atomic<bool>> session_pressure)
{
    return std::make_unique<Member>(Engine(engine), instructions, native_team, model, progress,
                                    std::move(session_pressure));
}

EndpointResult ProbeMember(const std::string& engine)
{
    const Scratch directory;
    return ProbeAcp(Settings(Engine(engine), directory, {}));
}

} // namespace agent::hosts::acp
