#include <fcntl.h>
#include <io.h>

#include <chrono>
#include <cstdio>
#include <deque>
#include <filesystem>
#include <iostream>
#include <iterator>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "agent/hosts/acp/deployment.h"
#include "agent/hosts/team/review_team.h"

namespace
{
using namespace agent::hosts::acp;
using namespace agent::orchestration;
using namespace agent::hosts::team;
using namespace std::chrono_literals;
namespace fs = std::filesystem;

// 这是演示工单的验收条件。端点运行成功后，还要核对该岗位本应交付的凭据。
struct SampleRole
{
    const char* id;
    const char* instruction;
    const char* evidence;
};

constexpr SampleRole Qa{"qa", "For verify return decision pass with evidence abc.", "abc"};
constexpr SampleRole Lead{
    "lead", "For review require evidence abc. Return decision approve with the uppercase evidence.", "ABC"};
constexpr SampleRole Builder{"builder",
                             "For build require evidence ABC. Return decision done with the evidence reversed.", "CBA"};
constexpr SampleRole Roles[] = {Qa, Lead, Builder};

int RunTeam(const fs::path& file)
{
    const auto deployment = LoadDeployment(file);
    std::deque<AgentWorld::Job> jobs;
    ReviewTeam team(
        "sample",
        [&](AgentWorld::Job job)
        {
            jobs.push_back(std::move(job));
            return true;
        },
        TeamRoster{}, 120s);
    auto& world = team.World();
    std::vector<AgentWorld::EndpointBinding> bindings;
    for (const auto& role : Roles)
    {
        std::string instructions =
            "Synthetic handoff test only. No files or tools. Return ONLY a JSON object, no markdown. Copy order, "
            "revision (integer), artifact. Add decision and evidence (strings). ";
        instructions += role.instruction;
        instructions += " If input is invalid, return reject with evidence mismatch. Input:";
        bindings.push_back({role.id, MakeMember(deployment.engines.at(role.id), instructions)});
    }
    if (!world.ReplaceEndpoints(std::move(bindings)))
    {
        throw std::runtime_error("team binding failed");
    }
    std::size_t step = 0;
    world.Subscribe<CommandResult>(
        [&](const CommandResult& result)
        {
            if (result.status != CommandStatus::Succeeded)
            {
                std::cerr << result.target << " execution failed " << result.error << "\n";
                return Reaction::Rejected;
            }
            const auto reply = nlohmann::json::parse(result.Content(), nullptr, false);
            if (step >= std::size(Roles) || result.target != Roles[step].id || !reply.is_object() ||
                !reply.contains("evidence") || reply["evidence"] != Roles[step].evidence)
            {
                // ReviewTeam 可能已排入下一条命令。在当前分发结束前取消，避免把错误凭据交给下游。
                world.Close();
                return Reaction::Rejected;
            }
            ++step;
            std::cout << result.target << " (" << deployment.engines.at(result.target) << ") replied\n";
            return Reaction::Applied;
        });
    world.Publish("sample-1", DeliverySubmitted{1, "author", "text", "synthetic.txt"});
    world.Publish("ready", MethodAvailable{"qa", "text"});
    while (!world.Idle())
    {
        world.Pump();
        if (!jobs.empty())
        {
            auto job = std::move(jobs.front());
            jobs.pop_front();
            job();
        }
    }
    world.Close();
    if (team.Current() != Stage::Done || step != std::size(Roles))
    {
        throw std::runtime_error("handoff failed or invalid evidence");
    }
    std::cout << "synthetic handoff complete\n";
    return 0;
}

} // namespace

int wmain(int argc, wchar_t** argv)
try
{
    const std::wstring option = argc > 1 ? argv[1] : L"";
    if (argc != 3 || (option != L"--probe" && option != L"--check" && option != L"--run" && option != L"--team"))
    {
        std::cout << "agent-acp --probe|--check|--run codex|claude-code|dsh\n"
                     "agent-acp --team <acp-team.json>\n"
                     "Only --probe stops after the local handshake. Other modes may incur model charges.\n"
                     "--run reads UTF-8 text from stdin.\n";
        return option == L"--help" ? 0 : 2;
    }
    if (option == L"--team")
    {
        return RunTeam(argv[2]);
    }
    const auto engine = fs::path(argv[2]).string();
    EndpointResult result;
    if (option == L"--probe")
    {
        result = ProbeMember(engine);
    }
    else
    {
        std::string input = "Synthetic connection check. Do not use files or tools. Reply with exactly READY.";
        if (option == L"--run")
        {
            _setmode(_fileno(stdin), _O_BINARY);
            _setmode(_fileno(stdout), _O_BINARY);
            input.resize(128001);
            std::cin.read(input.data(), static_cast<std::streamsize>(input.size()));
            input.resize(static_cast<std::size_t>(std::cin.gcount()));
        }
        result = MakeMember(engine, {})->Execute({"single", engine, input, 120s, {}});
    }
    if (result.status != EndpointStatus::Succeeded)
    {
        std::cerr << engine << " failed " << result.error << "\n";
        return 1;
    }
    if (option == L"--check")
    {
        const auto first = result.content.find_first_not_of(" \n\r\t");
        const auto last = result.content.find_last_not_of(" \n\r\t");
        if (first == std::string::npos || result.content.substr(first, last + 1 - first) != "READY")
        {
            throw std::runtime_error("unexpected check response");
        }
        std::cout << engine << " READY\n";
        return 0;
    }
    std::cout << result.content << '\n';
    return 0;
}
catch (const nlohmann::json::exception&)
{
    std::cerr << "invalid ACP team file\n";
    return 2;
}
catch (const std::exception& ex)
{
    std::cerr << "agent-acp: " << ex.what() << "\n";
    return 2;
}
