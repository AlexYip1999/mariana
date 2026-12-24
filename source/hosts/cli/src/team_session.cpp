#include "team_session.h"

#include <algorithm>
#include <sstream>
#include <stdexcept>
#include <utility>

#include <nlohmann/json.hpp>

namespace agent::hosts::cli
{
namespace
{
using orchestration::CommandStatus;
using team::Stage;

std::string StageName(Stage stage)
{
    switch (stage)
    {
        case Stage::Empty:
        {
            return "empty";
        }
        case Stage::Waiting:
        {
            return "waiting";
        }
        case Stage::Verifying:
        {
            return "verifying";
        }
        case Stage::Reviewing:
        {
            return "reviewing";
        }
        case Stage::Building:
        {
            return "building";
        }
        case Stage::Done:
        {
            return "done";
        }
        case Stage::Rejected:
        {
            return "rejected";
        }
        case Stage::Withdrawn:
        {
            return "withdrawn";
        }
        case Stage::Failed:
        {
            return "failed";
        }
    }
    throw std::logic_error("invalid task stage");
}

std::string StateName(CommandStatus status)
{
    switch (status)
    {
        case CommandStatus::Queued:
        {
            return "queued";
        }
        case CommandStatus::Running:
        {
            return "running";
        }
        case CommandStatus::Succeeded:
        {
            return "succeeded";
        }
        case CommandStatus::Failed:
        {
            return "failed";
        }
        case CommandStatus::Cancelled:
        {
            return "cancelled";
        }
        case CommandStatus::Expired:
        {
            return "expired";
        }
        case CommandStatus::Superseded:
        {
            return "superseded";
        }
    }
    throw std::logic_error("invalid command status");
}

std::string Quote(const std::string& text)
{
    return nlohmann::json(text).dump(-1, ' ', false, nlohmann::json::error_handler_t::replace);
}

// 只等输入事件处理完。由它触发的命令留给后台执行，状态可立刻查询。
template <class T> void Publish(orchestration::AgentWorld& world, std::size_t& sequence, T event)
{
    const auto key = "cli/" + std::to_string(++sequence);
    const auto admission = world.Publish(key, std::move(event));
    if (admission != orchestration::Admission::Accepted)
    {
        throw std::runtime_error(admission == orchestration::Admission::Full ? "event queue full"
                                                                             : "event not accepted");
    }
    do
    {
        world.Pump();
        const auto report = world.EventReport(key);
        if (!report || report->failed || (!report->pending && !report->applied))
        {
            throw std::invalid_argument("event rejected by team rules");
        }
        if (!report->pending)
        {
            return;
        }
    } while (!world.Idle());
    throw std::runtime_error("event did not settle");
}
} // namespace

TeamSession::TeamSession(std::string name, TeamSetup setup)
    : m_name(std::move(name))
    , m_setup(std::move(setup))
    , m_host(
          [this](orchestration::AgentWorld::Post post) -> orchestration::AgentWorld&
          {
              m_team = std::make_unique<team::ReviewTeam>("default", std::move(post), m_setup.roster, m_setup.timeout);
              if (!m_setup.activate(*m_team))
              {
                  throw std::runtime_error("team activation failed");
              }
              auto& world = m_team->World();
              world.Subscribe<orchestration::CommandResult>(
                  [this](const auto& result)
                  {
                      Record(result);
                      return orchestration::Reaction::Applied;
                  });
              return world;
          })
{}

std::string TeamSession::Describe() const
{
    return "team=" + m_name + " " + m_setup.description;
}

void TeamSession::Record(const orchestration::CommandResult& result)
{
    const auto found = m_history.find(result.id.substr(0, result.id.find('/')));
    if (found == m_history.end())
    {
        return;
    }
    auto& history = found->second;
    // 在频繁撤权、改派时只保留最近的终态，不长期持有完整模型记录。
    if (history.size() == 16)
    {
        history.pop_front();
    }
    std::string line = result.id + " member=" + result.target + " state=" + StateName(result.status);
    if (!result.error.empty())
    {
        line += " error=" + Quote(result.error);
    }
    history.push_back(std::move(line));
}

std::string TeamSession::Dispatch(const std::string& id, const std::string& method, const std::string& text)
{
    std::string response;
    m_host.Invoke(
        [&](auto& world)
        {
            const team::DeliverySubmitted task{1, "@operator", method, text};
            if (const auto old = m_team->LookupOrder(id))
            {
                if (old->delivery != task)
                {
                    throw std::invalid_argument("task id conflict: " + id);
                }
                response = "duplicate " + Snapshot(id, false);
                return;
            }
            if (m_history.size() >= team::ReviewTeam::MaxOrders)
            {
                throw std::runtime_error("task capacity reached (32 per team)");
            }
            Publish(world, m_sequence, team::OrderSubmitted{id, task});
            m_history.try_emplace(id);
            response = "accepted " + Snapshot(id, false);
        });
    return response;
}

std::string TeamSession::Event(const std::string& event, const std::string& member, const std::string& method)
{
    const auto& qa = m_setup.roster.verifiers;
    if (std::find(qa.begin(), qa.end(), member) == qa.end())
    {
        throw std::invalid_argument("unknown verifier: " + member);
    }
    m_host.Invoke(
        [&](auto& world)
        {
            if (event == "available")
            {
                Publish(world, m_sequence, team::MethodAvailable{member, method});
            }
            else if (event == "unavailable")
            {
                Publish(world, m_sequence, team::MethodUnavailable{member, method});
            }
            else
            {
                throw std::invalid_argument("unknown method event");
            }
        });
    return "event=" + event + " member=" + member + " method=" + method + "\n";
}

std::string TeamSession::Cancel(const std::string& id)
{
    std::string response;
    m_host.Invoke(
        [&](auto& world)
        {
            const auto order = m_team->LookupOrder(id);
            if (!order)
            {
                throw std::invalid_argument("unknown task: " + id);
            }
            if (order->stage == Stage::Done || order->stage == Stage::Rejected || order->stage == Stage::Failed)
            {
                throw std::invalid_argument("task already finished: " + id);
            }
            Publish(world, m_sequence, team::OrderWithdrawn{id, order->delivery.revision});
            response = Snapshot(id, false);
        });
    return response;
}

std::string TeamSession::Snapshot(const std::string& id, bool detail) const
{
    const auto order = m_team->LookupOrder(id);
    if (!order)
    {
        throw std::invalid_argument("unknown task: " + id);
    }
    std::ostringstream out;
    out << "task=" << id << " stage=" << StageName(order->stage) << " method=" << order->delivery.method;
    if (!order->active.empty())
    {
        const auto command = m_team->World().Lookup(order->active);
        if (command)
        {
            out << " member=" << order->assignee << " state=" << StateName(command->status);
        }
    }
    else if (order->stage == Stage::Waiting)
    {
        const auto methods = m_team->AvailableMethods();
        const bool matched =
            std::any_of(methods.begin(), methods.end(),
                        [&](const auto& entry)
                        {
                            const auto& names = entry.second;
                            return std::find(names.begin(), names.end(), order->delivery.method) != names.end();
                        });
        out << (matched ? " state=waiting-for-capacity" : " state=waiting-for-method");
    }
    else if (order->stage == Stage::Reviewing || order->stage == Stage::Building)
    {
        out << " state=waiting-for-capacity";
    }
    out << "\n";
    if (detail)
    {
        out << "  input=" << Quote(order->delivery.artifact) << "\n";
        for (const auto& line : m_history.at(id))
        {
            out << "  " << line << "\n";
        }
        if (order->stage == Stage::Done || order->stage == Stage::Rejected)
        {
            out << "  result=" << Quote(order->evidence) << "\n";
        }
    }
    return out.str();
}

std::string TeamSession::Status(const std::string& id)
{
    std::string response;
    m_host.Invoke(
        [&](auto& world)
        {
            if (!id.empty())
            {
                response = Snapshot(id, true);
                return;
            }
            response = "team=" + m_name + " tasks=" + std::to_string(m_history.size()) +
                       (world.Idle() ? " scheduler=idle\n" : " scheduler=busy\n");
            for (const auto& [member, methods] : m_team->AvailableMethods())
            {
                response += "verifier=" + member + " methods=" + nlohmann::json(methods).dump() + "\n";
            }
            for (const auto& entry : m_history)
            {
                response += Snapshot(entry.first, false);
            }
        });
    return response;
}

bool TeamSession::Wait(std::chrono::milliseconds timeout)
{
    return m_host.WaitIdle(timeout);
}

bool TeamSession::Successful()
{
    bool success = true;
    m_host.Invoke(
        [&](auto& world)
        {
            success = world.Idle();
            for (const auto& entry : m_history)
            {
                const auto stage = m_team->LookupOrder(entry.first)->stage;
                success = success && (stage == Stage::Done || stage == Stage::Withdrawn);
            }
        });
    return success;
}

} // namespace agent::hosts::cli
