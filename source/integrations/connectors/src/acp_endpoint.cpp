#include "agent/connectors/acp_endpoint.h"

#include <limits>
#include <map>
#include <stdexcept>
#include <string_view>
#include <utility>

#include <nlohmann/json.hpp>

#include "connector_process.h"

namespace agent::connectors
{
namespace
{
using namespace orchestration;
using Clock = std::chrono::steady_clock;
using Json = nlohmann::json;

const char* EngineName(AcpEngine engine)
{
    switch (engine)
    {
        case AcpEngine::Codex:
        {
            return "codex";
        }
        case AcpEngine::ClaudeCode:
        {
            return "claude-code";
        }
        case AcpEngine::Dsh:
        {
            return "dsh";
        }
    }
    throw std::invalid_argument("unsupported ACP engine");
}

std::string Utf8(const std::filesystem::path& path)
{
    const auto bytes = path.u8string();
    return {bytes.begin(), bytes.end()};
}

bool ValidPaths(const AcpConfig& config)
{
    // 防止部署后工作区或脚本路径被重新指向另一个目录。
    const auto canonical = [](const std::filesystem::path& path)
    {
        std::error_code ec;
        return path.is_absolute() && std::filesystem::canonical(path, ec) == path && !ec;
    };
    return canonical(config.node) && canonical(config.bridge) && canonical(config.workspace) &&
           std::filesystem::is_regular_file(config.node) && std::filesystem::is_regular_file(config.bridge) &&
           std::filesystem::is_directory(config.workspace);
}

// The final text is supplied by the model. Only the bridge's adjacent,
// bounded receipt can attest that both children actually finished.
std::optional<NativeTeamReceipt> Receipt(const Json& reply)
{
    const auto team = reply.find("nativeTeam");
    if (team == reply.end() || !team->is_object() || team->size() != 1)
    {
        return {};
    }
    const auto children = team->find("children");
    if (children == team->end() || !children->is_array() || children->size() != 2 || !children->at(0).is_string() ||
        !children->at(1).is_string())
    {
        return {};
    }
    NativeTeamReceipt result{children->get<std::array<std::string, 2>>()};
    if (!result.Valid())
    {
        return {};
    }
    return result;
}

// Only a short, validated prefix of bridge-authored events may precede the
// original reply. A bridge without streaming support returns that reply alone.
class NativeStream
{
  public:
    void Read(std::string_view line, const EndpointRequest& request, const NativeProgress& notify)
    {
        if (m_reply || line.size() > 256)
        {
            m_reply = true;
            return;
        }
        std::size_t keys = 0;
        const auto count = [&](int, Json::parse_event_t event, Json&)
        {
            keys += event == Json::parse_event_t::key;
            return true;
        };
        const auto frame = Json::parse(line, count, false);
        if (!frame.contains("progress"))
        {
            m_reply = true;
            return;
        }
        const auto& event = frame.at("progress");
        if (keys != 3 || frame.size() != 1 || event.size() != 2 || !event.contains("kind") ||
            !event.contains("agentId") || !event.at("agentId").is_string() || !event.at("kind").is_string())
        {
            throw std::runtime_error("ACP: native_unverified");
        }
        const auto& kind = event.at("kind").get_ref<const std::string&>();
        const auto& id = event.at("agentId").get_ref<const std::string&>();
        constexpr std::string_view prefix = "native/";
        if (!id.starts_with(prefix) || id.size() != prefix.size() + 12 ||
            id.find_first_not_of("0123456789abcdef", prefix.size()) != std::string::npos)
        {
            throw std::runtime_error("ACP: native_unverified");
        }
        auto digest = id.substr(prefix.size());
        auto it = m_children.find(digest);
        if (kind == "started" && it == m_children.end() && m_children.size() < 2)
        {
            m_children.emplace(std::move(digest), false);
        }
        else if (kind == "reported" && it != m_children.end() && !it->second)
        {
            it->second = true;
        }
        else
        {
            throw std::runtime_error("ACP: native_unverified");
        }
        m_offset += line.size();
        try
        {
            notify(request.id, request.target, kind, id);
        }
        catch (...)
        {
            // A disconnected observer cannot change the execution result.
        }
    }

    std::size_t Offset() const
    {
        return m_offset;
    }

    bool Matches(const NativeTeamReceipt& receipt) const
    {
        if (m_children.empty())
        {
            return true;
        }
        for (const auto& child : receipt.children)
        {
            const auto it = m_children.find(child);
            if (it == m_children.end() || !it->second)
            {
                return false;
            }
        }
        return true;
    }

  private:
    std::map<std::string, bool> m_children;
    std::size_t m_offset = 0;
    bool m_reply = false;
};

class AcpEndpoint final : public AgentEndpoint
{
  public:
    explicit AcpEndpoint(AcpConfig config)
        : m_config(std::move(config))
    {
        EngineName(m_config.engine);
        if (!ValidPaths(m_config))
        {
            throw std::invalid_argument("ACP requires canonical paths to Node, bridge and workspace");
        }
    }

    EndpointResult Execute(const EndpointRequest& request) override
    {
        return Run(&request, request.timeout, request.stop);
    }

    EndpointResult Run(const EndpointRequest* request, std::chrono::milliseconds timeout, std::stop_token stop)
    {
        if (stop.stop_requested())
        {
            return {EndpointStatus::Cancelled, {}, "ACP cancelled", {}};
        }
        if (timeout.count() <= 0)
        {
            return {EndpointStatus::Expired, {}, "ACP timeout", {}};
        }
        if (timeout > std::chrono::milliseconds(std::numeric_limits<int>::max()))
        {
            return {EndpointStatus::Failed, {}, "invalid ACP timeout", {}};
        }
        const auto deadline = Clock::now() + timeout;
        try
        {
            if (!ValidPaths(m_config))
            {
                return {EndpointStatus::Failed, {}, "ACP paths changed", {}};
            }
            const auto* input = request ? &request->input : nullptr;
            Json payload{{"engine", EngineName(m_config.engine)}, {"operation", input ? "execute" : "probe"}};
            if (input)
            {
                if (input->empty() || input->size() + m_config.instructions.size() > 128000)
                {
                    return {EndpointStatus::Failed, {}, "ACP: input_limit", {}};
                }
                payload["input"] = m_channel ? "Next work order. Use this order ID and current requirements. "
                                               "Return only the same three-field JSON format.\n\n" +
                                                   *input
                                   : m_config.instructions.empty() ? *input
                                                                   : m_config.instructions + "\n\n" + *input;
                if (!m_config.model.empty())
                {
                    constexpr auto letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
                    if (m_config.model.size() > 128 || m_config.model.find_first_of(letters) != 0 ||
                        m_config.model.find_first_not_of(std::string(letters) + "._:/+[]-") != std::string::npos)
                    {
                        return {EndpointStatus::Failed, {}, "ACP: model_unavailable", {}};
                    }
                    payload["model"] = m_config.model;
                }
                if (m_config.native_team)
                {
                    payload["nativeTeam"] = true;
                }
            }
            NativeStream stream;
            const auto bridge = Utf8(m_config.bridge);
            detail::ProcessRequest process{m_config.node, {bridge}, m_config.workspace, {}, deadline, stop};
            if (input && !m_config.native_team && input->find("\"maxArtifactBytes\"") != std::string::npos)
            {
                const auto order = Json::parse(*input, nullptr, false);
                if (order.is_object() && order.contains("order") && order.contains("goal") &&
                    order.contains("maxArtifactBytes") && order.at("maxArtifactBytes") == 1048576)
                {
                    process.artifact_reply = true;
                    payload["artifactReply"] = true;
                }
            }
            if (request && m_config.native_team && m_config.progress)
            {
                payload["progress"] = true;
                process.on_line = [&](std::string_view line)
                {
                    stream.Read(line, *request, m_config.progress);
                };
            }
            const bool retained = input && m_config.session_pressure && !m_config.native_team;
            if (retained)
            {
                process.args.emplace_back("--role-session");
                if (!m_channel)
                {
                    m_channel = detail::OpenChannel(process);
                }
                payload["turn"] = ++m_turn;
            }
            process.input = payload.dump() + (retained ? "\n" : "");
            auto result = retained ? m_channel->Exchange(process) : detail::RunProcess(process);
            auto reply = Json::parse(std::string_view(result.output).substr(stream.Offset()), nullptr, false);
            if (result.exit_code != 0 || !reply.is_object() || !reply["ok"].is_boolean())
            {
                return {EndpointStatus::Failed, {}, "invalid ACP bridge response", {}};
            }
            if (retained && reply["ok"] == true)
            {
                if (reply.value("turn", 0u) != m_turn)
                {
                    return {EndpointStatus::Failed, {}, "invalid ACP turn", {}};
                }
                m_config.session_pressure->store(reply.value("compact", false));
            }
            if (reply["ok"] == true && reply["text"].is_string())
            {
                auto text = reply["text"].get<std::string>();
                if (text.find_first_not_of(" \t\r\n") != std::string::npos)
                {
                    EndpointResult delivery{EndpointStatus::Succeeded, std::move(text), {}, {}};
                    if (input && m_config.native_team)
                    {
                        delivery.native_team = Receipt(reply);
                        if (!delivery.native_team || !stream.Matches(*delivery.native_team))
                        {
                            return {EndpointStatus::Failed, {}, "ACP: native_unverified", {}};
                        }
                    }
                    return delivery;
                }
            }
            if (reply["code"] == "cancelled")
            {
                return {EndpointStatus::Cancelled, {}, "ACP cancelled", {}};
            }
            const auto code = reply["code"].is_string() ? reply["code"].get<std::string>() : "invalid_reply";
            return {EndpointStatus::Failed, {}, "ACP: " + code, {}};
        }
        catch (const Json::exception&)
        {
            return {EndpointStatus::Failed, {}, "invalid ACP data", {}};
        }
        catch (const std::exception& ex)
        {
            const auto status = stop.stop_requested()      ? EndpointStatus::Cancelled
                                : Clock::now() >= deadline ? EndpointStatus::Expired
                                                           : EndpointStatus::Failed;
            return {status, {}, ex.what(), {}};
        }
    }

  private:
    AcpConfig m_config;
    std::unique_ptr<detail::ProcessChannel> m_channel;
    unsigned m_turn = 0;
};

} // namespace

std::unique_ptr<AgentEndpoint> MakeAcpEndpoint(AcpConfig config)
{
    return std::make_unique<AcpEndpoint>(std::move(config));
}

EndpointResult ProbeAcp(AcpConfig config, std::chrono::milliseconds timeout, std::stop_token stop)
{
    return AcpEndpoint(std::move(config)).Run(nullptr, timeout, stop);
}

} // namespace agent::connectors
