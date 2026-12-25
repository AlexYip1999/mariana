#include "agent/hosts/organization/batch.h"
#include "agent/hosts/organization/session.h"

#include <cstdlib>
#include <iostream>
#include <map>
#include <mutex>
#include <stdexcept>
#include <string_view>
#include <utility>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace
{
using agent::hosts::organization::Batch;
using agent::hosts::organization::Progress;
using agent::hosts::organization::Session;
using Json = nlohmann::json;

// Workers may publish between replies or while a request is in flight. Never
// hold the output lock while executing a request or joining a team's workers.
bool WriteLine(const Json& frame)
{
    const auto line = frame.dump(-1, ' ', false, Json::error_handler_t::replace);
    static std::mutex output;
    std::lock_guard guard(output);
    std::cout << line << '\n' << std::flush;
    return std::cout.good();
}

// One ordered request stream. Worlds run independently of the reader thread.
class Host
{
  public:
    explicit Host(bool progress)
        : m_progress(progress)
    {}

    Json Execute(const Json& request)
    {
        const auto op = request.at("op").get<std::string>();
        if (op == "capabilities")
        {
            Json capabilities;
            capabilities["acp"] = Session::HasAcp();
            capabilities["nativeTeam"] = Session::HasAcp();
            capabilities["subteams"] = true;
            capabilities["autonomous"] = true;
            capabilities["plannerAdapter"] = {{"version", 1}, {"schemaVersions", Json::array({1, 2})}};
            capabilities["verifiedBatch"] = {{"version", 1}};
            if (Session::HasAcp())
            {
                capabilities["roleSessions"] = {{"version", 1}, {"limit", 8}};
            }
            capabilities["artifactChannel"] = {{"version", 1}, {"maxArtifactBytes", 1048576}, {"chunkBytes", 16384}};
            capabilities["segmentedBatch"] = {{"version", 1}};
            if (m_progress)
            {
                capabilities["progress"] = true;
                capabilities["orderProgress"] = true;
                capabilities["nativeProgress"] = Session::HasAcp();
            }
            return capabilities;
        }
        if (op == "role.release" || op == "role.status")
        {
            return Batch::SessionControl(*m_roles, request);
        }
        if (op == "plan")
        {
            return Session::Plan(request.at("definition"));
        }
        if (op.starts_with("batch."))
        {
            return ExecuteBatch(op, request);
        }
        if (op == "start")
        {
            const auto& definition = request.at("definition");
            const auto id = definition.at("id").get<std::string>();
            CheckCapacity(id);
            auto session = std::make_unique<Session>(definition, Observer(id));
            auto state = session->Snapshot();
            m_teams.emplace(id, std::move(session));
            return state;
        }
        const auto it = m_teams.find(request.at("id").get<std::string>());
        if (it == m_teams.end())
        {
            throw std::invalid_argument("team is not running");
        }
        auto& session = *it->second;
        if (op == "stop")
        {
            m_teams.erase(it);
            return nullptr;
        }
        if (op == "dispatch")
        {
            session.Dispatch(request.at("task"), request.at("method"), request.at("text"));
        }
        else if (op == "method")
        {
            session.SetMethod(request.at("member"), request.at("method"), request.at("available"));
        }
        else if (op == "cancel")
        {
            session.Cancel(request.at("task"));
        }
        else if (op != "status")
        {
            throw std::invalid_argument("unknown request");
        }
        return session.Snapshot();
    }

  private:
    Progress Observer(const std::string& id) const
    {
        if (!m_progress)
        {
            return {};
        }
        return [id](const std::string& command, const std::string& target, const Json& event)
        {
            Json row;
            row["id"] = id;
            row["command"] = command;
            row["target"] = target;
            row["event"] = event;
            WriteLine({{"progress", std::move(row)}});
        };
    }

    void CheckCapacity(const std::string& id) const
    {
        if (m_teams.contains(id) || m_batches.contains(id) || m_teams.size() + m_batches.size() >= 4)
        {
            throw std::invalid_argument("team already running or four active teams reached");
        }
    }

    Json ExecuteBatch(const std::string& op, const Json& request)
    {
        const auto id = request.at("id").get<std::string>();
        if (op == "batch.start")
        {
            CheckCapacity(id);
            auto batch = std::make_unique<Batch>(request, Batch::Factory{}, Observer(id), m_roles);
            return m_batches.emplace(id, std::move(batch)).first->second->Snapshot();
        }
        const auto it = m_batches.find(id);
        if (it == m_batches.end())
        {
            throw std::invalid_argument("batch is not running");
        }
        if (op == "batch.artifact")
        {
            return it->second->ReadArtifact(request);
        }
        if (op == "batch.stop")
        {
            m_batches.erase(it);
            return nullptr;
        }
        if (op == "batch.cancel")
        {
            it->second->Cancel();
        }
        else if (op != "batch.status")
        {
            throw std::invalid_argument("unknown batch operation");
        }
        return it->second->Snapshot();
    }

    const bool m_progress;
    std::shared_ptr<Batch::Sessions> m_roles = Batch::CreateSessions();
    std::map<std::string, std::unique_ptr<Session>> m_teams;
    std::map<std::string, std::unique_ptr<Batch>> m_batches;
};

Json Respond(Host& host, const std::string& line)
{
    Json result;
    result["ok"] = false;
    try
    {
        if (line.size() > 4 * 1024 * 1024)
        {
            throw std::invalid_argument("request too large");
        }
        result["data"] = host.Execute(Json::parse(line));
        result["ok"] = true;
    }
    catch (const Json::exception&)
    {
        result["error"] = "invalid request";
    }
    catch (const std::invalid_argument& ex)
    {
        result["error"] = ex.what();
    }
    catch (const std::exception&)
    {
        result["error"] = "organization operation failed";
    }
    return result;
}
} // namespace

int main()
{
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    std::cin.tie(nullptr);
    const auto* progress = std::getenv("MARIANA_HUB_PROGRESS");
    Host host(progress && std::string_view(progress) == "1");
    std::string line;
    while (std::getline(std::cin, line))
    {
        if (!WriteLine(Respond(host, line)))
        {
            return 1;
        }
    }
    return std::cin.bad() ? 1 : 0;
}
