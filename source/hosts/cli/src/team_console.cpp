#include "team_console.h"

#include <charconv>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <utility>

#include <nlohmann/json.hpp>

#include "agent/hosts/cli/cli_command.h"
#ifdef AGENT_HAS_ASSEMBLY
#include "agent/hosts/common/workspace_plan.h"
#endif
#include "agent/hosts/organization/session.h"
#include "team_session.h"

namespace agent::hosts::cli
{
namespace
{
struct CommandSpec
{
    const char* name;
    const char* usage;
};

constexpr CommandSpec Plan{"plan", "/plan [workspace | offline [roster.json] | acp engines.json | org team.json]"};
constexpr CommandSpec Team{
    "team",
    "/team create <name> [offline [roster.json] | acp engines.json | org team.json] | /team show | /team close"};
constexpr CommandSpec Dispatch{"dispatch", "/dispatch <id> <method|-> <task text>"};
constexpr CommandSpec Event{"event", "/event available|unavailable <member> <method> | /event withdraw <id>"};
constexpr CommandSpec Status{"status", "/status [id]"};
constexpr CommandSpec Wait{"wait", "/wait [timeout-ms]"};
constexpr CommandSpec Cancel{"cancel", "/cancel <id>"};
constexpr CommandSpec Commands[] = {Plan, Team, Dispatch, Event, Status, Wait, Cancel};

std::string Trim(const std::string& input)
{
    const auto start = input.find_first_not_of(" \t\r");
    return start == std::string::npos ? "" : input.substr(start, input.find_last_not_of(" \t\r") - start + 1);
}

std::string Take(std::string& text)
{
    const auto pos = text.find_first_of(" \t");
    auto token = text.substr(0, pos);
    text = pos == std::string::npos ? "" : Trim(text.substr(pos));
    return token;
}

bool Identifier(const std::string& value)
{
    return !value.empty() && value.size() <= 128 &&
           value.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") ==
               std::string::npos;
}

std::filesystem::path File(std::string text)
{
    if (text.size() >= 2 && text.front() == '"' && text.back() == '"')
    {
        text = text.substr(1, text.size() - 2);
    }
    return std::filesystem::path(std::u8string(text.begin(), text.end()));
}

TeamSetup Resolve(std::string args)
{
    const auto mode = Take(args);
    return PrepareTeam(mode, File(args));
}

using Json = nlohmann::json;

bool Organization(std::string args)
{
    return Take(args) == "org";
}

Json Definition(std::string args)
{
    Take(args);
    std::ifstream input(File(args), std::ios::binary | std::ios::ate);
    if (!input || input.tellg() < 1 || input.tellg() > 1024 * 1024)
    {
        throw std::invalid_argument("expected org <team.json> (up to 1 MiB)");
    }
    input.seekg(0);
    return Json::parse(input);
}

class OrganizationView final : public TeamView
{
  public:
    explicit OrganizationView(const Json& definition)
        : m_description(organization::Session::Plan(definition).dump(2) + "\n")
        , m_session(definition)
    {}

    std::string Describe() const override
    {
        return m_description;
    }

    std::string Dispatch(const std::string& id, const std::string& method, const std::string& text) override
    {
        m_session.Dispatch(id, method, text);
        return Status(id);
    }

    std::string Event(const std::string& event, const std::string& member, const std::string& method) override
    {
        m_session.SetMethod(member, method, event == "available");
        return Status("");
    }

    std::string Cancel(const std::string& id) override
    {
        m_session.Cancel(id);
        return Status(id);
    }

    std::string Status(const std::string& id) override
    {
        const auto state = m_session.Snapshot();
        if (id.empty())
        {
            return state.dump() + "\n";
        }
        for (const auto& task : state.at("tasks"))
        {
            if (task.at("id") == id)
            {
                return task.dump() + "\n";
            }
        }
        throw std::invalid_argument("unknown task");
    }

    bool Wait(std::chrono::milliseconds timeout) override
    {
        return m_session.Wait(timeout);
    }

    bool Successful() override
    {
        const auto state = m_session.Snapshot();
        for (const auto& task : state.at("tasks"))
        {
            if (task.at("stage") != "done" && task.at("stage") != "withdrawn")
            {
                return false;
            }
        }
        return state.at("idle").get<bool>();
    }

  private:
    std::string m_description;
    organization::Session m_session;
};

class TeamConsole
{
  public:
    bool Execute(const std::string& name, std::string args, std::ostream& out, std::ostream& err)
    {
        try
        {
            out << Run(name, Trim(args));
            return true;
        }
        catch (const nlohmann::json::exception&)
        {
            err << "team error: invalid JSON or team configuration\n";
        }
        catch (const std::exception& ex)
        {
            err << "team error: " << ex.what() << "\n";
        }
        return false;
    }

    bool Successful()
    {
        return !m_incomplete && (!m_session || m_session->Successful());
    }

  private:
    std::string Run(const std::string& name, std::string args)
    {
        if (name == Plan.name)
        {
            if (args.empty() && m_session)
            {
                return m_session->Describe();
            }
#ifdef AGENT_HAS_ASSEMBLY
            if (args == "workspace")
            {
                return common::ResolveWorkspacePlan().Describe();
            }
#endif
            if (Organization(args))
            {
                return organization::Session::Plan(Definition(args)).dump(2) + "\n";
            }
            return Resolve(args).description;
        }
        if (name == Team.name)
        {
            const auto action = Take(args);
            if (action == "create")
            {
                const auto id = Take(args);
                if (!Identifier(id))
                {
                    throw std::invalid_argument(Team.usage);
                }
                if (m_session)
                {
                    throw std::invalid_argument("team already active; use /team close before creating another");
                }
                if (Organization(args))
                {
                    auto definition = Definition(args);
                    definition["id"] = id;
                    m_session = std::make_unique<OrganizationView>(definition);
                }
                else
                {
                    m_session = std::make_unique<TeamSession>(id, Resolve(args));
                }
                return "created " + m_session->Describe();
            }
            if (action == "show" && args.empty() && m_session)
            {
                return m_session->Describe();
            }
            if (action == "close" && args.empty() && m_session)
            {
                m_incomplete = m_incomplete || !m_session->Successful();
                m_session.reset();
                return "team closed\n";
            }
            throw std::invalid_argument(Team.usage);
        }
        if (!m_session)
        {
            throw std::invalid_argument("create a team first with /team create <name>");
        }
        if (name == Dispatch.name)
        {
            const auto id = Take(args);
            auto method = Take(args);
            const bool omitted = method == "-";
            if (omitted)
            {
                method.clear();
            }
            if (!Identifier(id) || (!omitted && !Identifier(method)) || args.empty() || args.size() > 8192)
            {
                throw std::invalid_argument(Dispatch.usage);
            }
            // 多条任务共享一次能力唤醒。入队前检查 UTF-8，避免坏输入在以后才导致派单失败。
            static_cast<void>(nlohmann::json(args).dump());
            return m_session->Dispatch(id, method, args);
        }
        if (name == Event.name)
        {
            const auto event = Take(args);
            const auto member = Take(args);
            if (event == "withdraw" && Identifier(member) && args.empty())
            {
                return m_session->Cancel(member);
            }
            if ((event != "available" && event != "unavailable") || member.empty() || !Identifier(args))
            {
                throw std::invalid_argument(Event.usage);
            }
            return m_session->Event(event, member, args);
        }
        if (name == Cancel.name && Identifier(args))
        {
            return m_session->Cancel(args);
        }
        if (name == Status.name && (args.empty() || Identifier(args)))
        {
            return m_session->Status(args);
        }
        if (name == Wait.name)
        {
            int timeout = 30000;
            if (!args.empty())
            {
                const auto end = args.data() + args.size();
                const auto parsed = std::from_chars(args.data(), end, timeout);
                if (parsed.ec != std::errc() || parsed.ptr != end || timeout < 1 || timeout > 600000)
                {
                    throw std::invalid_argument("expected /wait [1..600000]");
                }
            }
            if (!m_session->Wait(std::chrono::milliseconds(timeout)))
            {
                throw std::runtime_error("wait timed out");
            }
            return m_session->Status("");
        }
        throw std::invalid_argument("unknown team command or invalid arguments; use /help");
    }

    std::unique_ptr<TeamView> m_session;
    bool m_incomplete = false;
};

class TeamCommand final : public CliCommand
{
  public:
    TeamCommand(CommandSpec spec, std::shared_ptr<TeamConsole> console)
        : m_spec(spec)
        , m_console(std::move(console))
    {}

    std::string Name() const override
    {
        return m_spec.name;
    }

    std::string Usage() const override
    {
        return m_spec.usage;
    }

    CommandResult Execute(CliContext&, runtime::Agent&, const std::string& args, std::ostream& out,
                          std::ostream& err) override
    {
        m_console->Execute(m_spec.name, args, out, err);
        return CommandResult::Handled;
    }

  private:
    CommandSpec m_spec;
    std::shared_ptr<TeamConsole> m_console;
};

int RunLines(std::istream& input, std::ostream& out, std::ostream& err, bool script)
{
    TeamConsole console;
    if (!script)
    {
        out << "Use /team create demo to start an offline team or /help for commands.\n";
    }
    std::string line;
    std::size_t number = 0;
    while (true)
    {
        if (!script)
        {
            out << "team> " << std::flush;
        }
        if (!std::getline(input, line))
        {
            break;
        }
        if (++number == 1 && line.starts_with("\xef\xbb\xbf"))
        {
            line.erase(0, 3);
        }
        line = Trim(line);
        if (line.empty() || line.front() == '#')
        {
            continue;
        }
        if (line == "/exit" || line == "/quit")
        {
            break;
        }
        if (line == "/help")
        {
            for (const auto& item : Commands)
            {
                out << item.usage << "\n";
            }
            out << "/exit | /quit\n";
            continue;
        }
        const auto command = Take(line);
        if (!command.starts_with('/') || !console.Execute(command.substr(1), line, out, err))
        {
            err << "invalid command at line " << number << " (use /help)\n";
            if (script)
            {
                return 2;
            }
        }
    }
    if (input.bad())
    {
        err << "team input failed\n";
        return 2;
    }
    if (script && !console.Successful())
    {
        err << "team has failed or unfinished tasks; check /wait and /status\n";
        return 1;
    }
    return 0;
}

} // namespace

void RegisterTeamCommands(CommandRegistry& commands)
{
    auto console = std::make_shared<TeamConsole>();
    for (const auto& spec : Commands)
    {
        commands.Add(std::make_shared<TeamCommand>(spec, console));
    }
}

int RunTeamConsole(const std::vector<std::string>& args, std::istream& in, std::ostream& out, std::ostream& err)
{
    if (args.size() == 1)
    {
        return RunLines(in, out, err, false);
    }
    if (args.size() == 3 && args[1] == "--script" && !args[2].empty())
    {
        std::ifstream file(File(args[2]), std::ios::binary);
        if (file)
        {
            return RunLines(file, out, err, true);
        }
        err << "cannot open team script\n";
        return 2;
    }
    err << "usage: agent-cli --team [--script <file>]\n";
    return 2;
}

} // namespace agent::hosts::cli
