#include "team_setup.h"

#include <memory>
#include <stdexcept>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#ifdef AGENT_HAS_ASSEMBLY
#include "agent/hosts/team/team_plan.h"
#endif
#ifdef AGENT_CLI_HAS_ACP
#include "agent/hosts/acp/deployment.h"
#endif

namespace agent::hosts::cli
{
namespace
{

// 仅演练交接，明确标记为模拟结果，不声称读取了文件或执行了用户要求的实际操作。
class OfflineMember final : public core::ChatModel
{
  public:
    explicit OfflineMember(std::string role)
        : m_role(std::move(role))
    {}

    core::ChatResponse Chat(const core::ChatRequest& request) override
    {
        auto task = nlohmann::json::parse(request.messages.back().content);
        const auto evidence = task.at("evidence").get<std::string>();
        const auto action = task.at("action").get<std::string>();
        const auto check = "checked:" + task.at("method").get<std::string>();
        if (m_role == "qa" && action == "verify")
        {
            task["decision"] = "pass";
            task["evidence"] = check;
        }
        else if (m_role == "lead" && action == "review" && evidence == check)
        {
            task["decision"] = "approve";
            task["evidence"] = "approved:" + check;
        }
        else if (m_role == "builder" && action == "build" && evidence == "approved:" + check)
        {
            task["decision"] = "done";
            task["evidence"] = "simulated:" + task.at("artifact").get<std::string>();
        }
        else
        {
            throw std::runtime_error("invalid offline handoff");
        }
        core::ChatResponse reply;
        reply.ok = true;
        reply.finish_reason = "stop";
        reply.content = task.dump();
        return reply;
    }

  private:
    std::string m_role;
};

TeamSetup Offline(const std::filesystem::path& file)
{
    TeamSetup setup;
#ifdef AGENT_HAS_ASSEMBLY
    if (!file.empty())
    {
        setup.roster = team::LoadRoster(file);
    }
    const team::TeamPlan plan(setup.roster,
                              [](const std::string& role, const std::string&)
                              {
                                  return std::make_shared<OfflineMember>(role);
                              });
    setup.description = "mode=offline (simulated)\n" + plan.Describe();
    setup.activate = [plan](team::ReviewTeam& group)
    {
        return plan.Activate(group);
    };
#else
    if (!file.empty())
    {
        throw std::invalid_argument("custom offline rosters require AGENT_CORE_BUILD_ASSEMBLY");
    }
    setup.description = "mode=offline (simulated)\nagent qa\nagent lead\nagent builder\n";
    setup.activate = [](team::ReviewTeam& group)
    {
        std::vector<orchestration::AgentWorld::Binding> bindings;
        const char* roles[] = {"qa", "lead", "builder"};
        for (const auto* role : roles)
        {
            bindings.push_back({role, team::MakeAgent(role, std::make_shared<OfflineMember>(role))});
        }
        return group.World().ReplaceBindings(std::move(bindings));
    };
#endif
    return setup;
}

#ifdef AGENT_CLI_HAS_ACP
std::string Instructions(const std::string& role)
{
    std::string prompt =
        "You handle one step of a text-only team task. No files, tools, or external actions. "
        "Input is JSON. The artifact field is the user's task. Return ONLY a JSON object with the same order, "
        "integer revision and exact artifact, plus decision and non-empty string evidence. "
        "If unable to proceed, use decision reject and explain why in evidence. ";
    if (role == "qa")
    {
        return prompt + "Apply the requested method. Return pass and a concrete draft answer in evidence.";
    }
    if (role == "lead")
    {
        return prompt +
               "Review the draft in evidence. If acceptable return approve and the reviewed answer in evidence.";
    }
    return prompt + "Deliver the reviewed work. Return done with the final answer in evidence.";
}

TeamSetup External(const std::filesystem::path& file)
{
    if (file.empty())
    {
        throw std::invalid_argument("acp requires an engine mapping file");
    }
    const auto deployment = acp::LoadDeployment(file);
    TeamSetup setup;
    setup.timeout = std::chrono::seconds(120);
    setup.description = "mode=acp (external model calls may incur charges)\n";
    for (const auto& [role, engine] : deployment.engines)
    {
        setup.description += "agent " + role + " engine=" + engine + "\n";
    }
    setup.activate = [deployment](team::ReviewTeam& group)
    {
        std::vector<orchestration::AgentWorld::EndpointBinding> bindings;
        for (const auto& [role, engine] : deployment.engines)
        {
            bindings.push_back({role, acp::MakeMember(engine, Instructions(role))});
        }
        return group.World().ReplaceEndpoints(std::move(bindings));
    };
    return setup;
}
#endif
} // namespace

TeamSetup PrepareTeam(const std::string& mode, const std::filesystem::path& file)
{
    if (mode.empty() || mode == "offline")
    {
        return Offline(file);
    }
    if (mode == "acp")
    {
#ifdef AGENT_CLI_HAS_ACP
        return External(file);
#else
        throw std::invalid_argument("this build has no ACP connector");
#endif
    }
    throw std::invalid_argument("expected offline or acp");
}

} // namespace agent::hosts::cli
