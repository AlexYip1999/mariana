#include "dynamic_team.h"

#include <algorithm>
#include <exception>
#include <mutex>
#include <semaphore>
#include <stdexcept>
#include <system_error>
#include <thread>
#include <utility>

#include "decisions.h"

namespace agent::hosts::organization
{
namespace
{
using namespace orchestration;
using namespace std::chrono_literals;
using Json = nlohmann::json;
using Clock = std::chrono::steady_clock;

struct Failure
{
    EndpointStatus status;
    std::string error;
};

// One slot per approved member, local to one work order. A second pass
// reuses the accepted reports from that member's own team.
struct Work
{
    MemberOptions::Endpoint worker;
    std::string report;
    int attempts = 0;
    Json reports = Json::array();
    Json decisions = Json::array();
    std::vector<std::string> completed;
};

Json JobFields(const Delegate& parent, const Assignment& job)
{
    Json fields;
    fields["after"] = Json::array();
    for (auto index : job.after)
    {
        fields["after"].push_back(parent.children.at(index).id);
    }
    if (!job.goal.empty())
    {
        fields["goal"] = job.goal;
    }
    return fields;
}

class Run
{
  public:
    Run(const EndpointRequest& request, const MemberOptions::Factory& factory, const Progress& progress)
        : m_request(request)
        , m_progress(request, progress)
        , m_deadline(Clock::now() + request.timeout)
    {
        if (factory)
        {
            m_factory = [this, &factory](const std::string& id)
            {
                std::lock_guard lock(m_factoryLock);
                return factory(id);
            };
        }
    }

    EndpointResult Execute(const Delegate& root, AgentEndpoint& lead, const std::string& goal)
    {
        std::stop_callback onCancel(m_request.stop,
                                    [this]
                                    {
                                        m_stop.request_stop();
                                    });
        try
        {
            Check();
            auto payload = Json::parse(m_request.input);
            Json task = Json::object();
            constexpr const char* publicFields[] = {"artifact", "goal", "acceptance", "evidence"};
            for (const auto* field : publicFields)
            {
                if (payload.contains(field))
                {
                    task[field] = payload.at(field);
                }
            }
            if (!goal.empty())
            {
                task["goal"] = goal;
            }

            Work state;
            Dispatch(root, task, state);
            m_progress.Emit("synthesizing", root.id);
            auto answer = Deliver(lead, m_request.target, std::move(payload), state);
            answer.delegated = std::move(state.completed);
            answer.coordination = Json{{"decisions", std::move(state.decisions)}}.dump();
            return answer;
        }
        catch (const Failure& failure)
        {
            m_progress.Stop(root.id, failure.status);
            return {failure.status, {}, failure.error, {}};
        }
        catch (...)
        {
            m_progress.Stop(root.id, EndpointStatus::Failed);
            return {EndpointStatus::Failed, {}, "ACP: dispatch_report", {}};
        }
    }

  private:
    std::chrono::milliseconds Check() const
    {
        if (m_stop.stop_requested())
        {
            throw Failure{EndpointStatus::Cancelled, "dispatch cancelled"};
        }
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(m_deadline - Clock::now());
        if (remaining <= 0ms)
        {
            throw Failure{EndpointStatus::Expired, "dispatch expired"};
        }
        return std::min(remaining, 120000ms);
    }

    EndpointRequest Request(const std::string& target, std::string input = "") const
    {
        return {m_request.id, target, std::move(input), Check(), m_stop.get_token()};
    }

    void Require(const EndpointResult& result, const char* fallback) const
    {
        Check();
        if (result.status != EndpointStatus::Succeeded)
        {
            throw Failure{result.status, result.error.starts_with("ACP: ") ? result.error : fallback};
        }
    }

    // The current worker always takes at least one branch. Nested waves
    // share three spare workers; a branch never waits for a free thread.
    template <class F> void Wave(const std::vector<std::size_t>& ready, F&& execute)
    {
        const auto run = [&](std::size_t index)
        {
            try
            {
                Check();
                execute(index);
            }
            catch (...)
            {
                {
                    std::lock_guard guard(m_lock);
                    if (!m_error)
                    {
                        m_error = std::current_exception();
                    }
                }
                m_stop.request_stop();
            }
        };
        std::vector<std::jthread> workers;
        workers.reserve(ready.size() - 1);
        for (const auto index : ready)
        {
            if (m_stop.stop_requested())
            {
                break;
            }
            if (index != ready.back() && m_spare.try_acquire())
            {
                try
                {
                    workers.emplace_back(
                        [&, index]
                        {
                            run(index);
                            m_spare.release();
                        });
                }
                catch (const std::system_error&)
                {
                    // Resource exhaustion before launch cannot duplicate an invocation.
                    m_spare.release();
                    run(index);
                }
            }
            else
            {
                run(index);
            }
        }
        workers.clear();
        {
            std::lock_guard guard(m_lock);
            if (m_error)
            {
                std::rethrow_exception(m_error);
            }
        }
        Check();
    }

    EndpointResult Deliver(AgentEndpoint& endpoint, const std::string& target, Json payload, const Work& state)
    {
        if (!state.reports.empty())
        {
            payload["reports"] = state.reports;
        }
        auto result = endpoint.Execute(Request(target, payload.dump()));
        Require(result, "ACP: dispatch_report");
        return result;
    }

    void Assign(const Delegate& parent, const Assignment& job, const Json& task, std::vector<Work>& slots,
                const std::optional<Revision>& revision)
    {
        const auto& id = parent.children.at(job.member).id;
        const auto attempt = slots.at(job.member).attempts + 1;
        m_progress.Emit("started", id, attempt);
        try
        {
            ExecuteJob(parent, job, task, slots, revision);
            m_progress.Emit("reported", id, attempt);
        }
        catch (const Failure& failure)
        {
            m_progress.Stop(id, failure.status, attempt);
            throw;
        }
        catch (...)
        {
            m_progress.Stop(id, EndpointStatus::Failed, attempt);
            throw;
        }
    }

    void ExecuteJob(const Delegate& parent, const Assignment& job, const Json& task, std::vector<Work>& slots,
                    const std::optional<Revision>& revision)
    {
        const auto& member = parent.children.at(job.member);
        auto& state = slots.at(job.member);
        Json input = task;
        if (parent.autonomous)
        {
            input["goal"] = job.goal;
        }
        if (!state.worker)
        {
            state.worker = m_factory ? m_factory(member.id) : MakeSpecialist(member);
            if (!state.worker)
            {
                throw Failure{EndpointStatus::Failed, "ACP: dispatch_report"};
            }
            // Peer reports are only for the named recipient. Do not pass
            // them (or correction feedback) through to another level.
            if (!member.children.empty())
            {
                Dispatch(member, input, state);
            }
        }
        for (const auto dependency : job.after)
        {
            input["dependencies"].push_back(
                {{"name", parent.children.at(dependency).name}, {"report", slots.at(dependency).report}});
        }
        if (revision && revision->member == job.member)
        {
            input["feedback"] = revision->feedback;
            input["previousReport"] = state.report;
        }
        if (!member.children.empty())
        {
            m_progress.Emit("synthesizing", member.id, state.attempts + 1);
        }
        auto result = Deliver(*state.worker, member.id, std::move(input), state);
        const auto& report = result.content;
        if (report.size() > 8192 || report.find('\0') != std::string::npos ||
            report.find_first_not_of(" \t\r\n") == std::string::npos)
        {
            throw Failure{EndpointStatus::Failed, "ACP: dispatch_report"};
        }
        static_cast<void>(Json(report).dump());
        state.report = std::move(result.content);
        ++state.attempts;
    }

    void Schedule(const Delegate& parent, const std::vector<Assignment>& jobs, const Json& task,
                  std::vector<Work>& slots, const std::optional<Revision>& revision)
    {
        // The planner only accepts edges to earlier assignments. A single
        // topological pass finds exactly the transitive rework set.
        std::vector<bool> pending(slots.size());
        const auto waits = [&](const Assignment& job)
        {
            return std::any_of(job.after.begin(), job.after.end(),
                               [&](auto i)
                               {
                                   return pending.at(i);
                               });
        };
        for (const auto& job : jobs)
        {
            pending.at(job.member) = !revision || revision->member == job.member || waits(job);
            if (pending.at(job.member) && m_progress.observer)
            {
                m_progress.Emit("assigned", parent.children.at(job.member).id, revision ? 2 : 1,
                                JobFields(parent, job));
            }
        }
        while (std::find(pending.begin(), pending.end(), true) != pending.end())
        {
            std::vector<std::size_t> ready;
            for (std::size_t i = 0; i < jobs.size(); ++i)
            {
                if (pending.at(jobs[i].member) && !waits(jobs[i]))
                {
                    ready.push_back(i);
                }
            }
            if (ready.empty())
            {
                throw Failure{EndpointStatus::Failed, "ACP: assignment_invalid"};
            }
            Wave(ready,
                 [&](auto i)
                 {
                     Assign(parent, jobs[i], task, slots, revision);
                 });
            for (auto i : ready)
            {
                pending[jobs[i].member] = false;
            }
        }
    }

    void Dispatch(const Delegate& parent, const Json& task, Work& state)
    {
        std::vector<Work> slots(parent.children.size());
        std::vector<Assignment> jobs;
        if (parent.autonomous)
        {
            m_progress.Emit("planning", parent.id);
            Require(PlanAssignments(parent, Request(parent.id), task, jobs, m_factory), "ACP: assignment_invalid");
            std::optional<Revision> revision;
            while (!jobs.empty())
            {
                Schedule(parent, jobs, task, slots, revision);
                std::vector<std::string> reports;
                for (const auto& job : jobs)
                {
                    reports.push_back(slots.at(job.member).report);
                }
                std::optional<Revision> correction;
                const int attempt = revision ? 2 : 1;
                m_progress.Emit("reviewing", parent.id, attempt);
                Require(ReviewAssignments(parent, Request(parent.id), task, jobs, reports, revision, correction,
                                          m_factory, &m_progress),
                        "ACP: review_invalid");
                if (!correction)
                {
                    m_progress.Emit("accepted", parent.id, attempt);
                    break;
                }
                if (revision)
                {
                    throw Failure{EndpointStatus::Failed, "ACP: rework_limit"};
                }
                revision = std::move(correction);
            }

            Json assignments = Json::array();
            for (const auto& job : jobs)
            {
                Json entry = JobFields(parent, job);
                entry["agentId"] = parent.children.at(job.member).id;
                entry["attempts"] = slots.at(job.member).attempts;
                if (revision && revision->member == job.member)
                {
                    entry["feedback"] = revision->feedback;
                }
                assignments.push_back(std::move(entry));
            }
            state.decisions.push_back({{"owner", parent.id}, {"jobs", std::move(assignments)}});
        }
        else
        {
            for (std::size_t i = 0; i < slots.size(); ++i)
            {
                jobs.push_back({i, {}, {}});
                m_progress.Emit("assigned", parent.children[i].id, 1, {{"after", Json::array()}});
            }
            for (const auto& job : jobs)
            {
                Assign(parent, job, task, slots, {});
            }
        }
        // Preserve the existing deterministic receipt order even if parallel
        // work finished out of order. Never include report text in metadata.
        for (std::size_t i = 0; i < slots.size(); ++i)
        {
            auto& child = slots[i];
            if (!child.attempts)
            {
                continue;
            }
            state.completed.insert(state.completed.end(), child.completed.begin(), child.completed.end());
            state.completed.push_back(parent.children[i].id);
            for (auto& item : child.decisions)
            {
                state.decisions.push_back(std::move(item));
            }
        }
        for (const auto& job : jobs)
        {
            auto& child = slots.at(job.member);
            Json report{{"name", parent.children.at(job.member).name}, {"report", std::move(child.report)}};
            if (parent.autonomous)
            {
                // Synthesis runs in a fresh session. Supply the actual assignment
                // and review outcome, without sharing any discarded draft.
                report["goal"] = job.goal;
                report["attempts"] = child.attempts;
                report["reviewed"] = true;
                report["after"] = Json::array();
                for (const auto dependency : job.after)
                {
                    report["after"].push_back(parent.children.at(dependency).name);
                }
            }
            state.reports.push_back(std::move(report));
        }
    }

    const EndpointRequest& m_request;
    TeamProgress m_progress;
    Clock::time_point m_deadline;
    MemberOptions::Factory m_factory;
    std::mutex m_factoryLock;
    std::stop_source m_stop;
    std::counting_semaphore<3> m_spare{3};
    std::mutex m_lock;
    std::exception_ptr m_error;
};

class DynamicTeam final : public AgentEndpoint
{
  public:
    DynamicTeam(MemberOptions::Endpoint lead, const Delegate& root, const std::string& goal,
                const MemberOptions::Factory& factory, const Progress& progress)
        : m_lead(std::move(lead))
        , m_root(root)
        , m_goal(goal)
        , m_factory(factory)
        , m_progress(progress)
    {
        if (!m_lead)
        {
            throw std::invalid_argument("missing team lead");
        }
    }

    EndpointResult Execute(const EndpointRequest& request) override
    {
        return Run(request, m_factory, m_progress).Execute(m_root, *m_lead, m_goal);
    }

  private:
    MemberOptions::Endpoint m_lead;
    Delegate m_root;
    std::string m_goal;
    MemberOptions::Factory m_factory;
    Progress m_progress;
};
} // namespace

MemberOptions::Endpoint MakeDynamicTeam(MemberOptions::Endpoint lead, const Delegate& root, const std::string& goal,
                                        const MemberOptions::Factory& factory, const Progress& progress)
{
    return std::make_unique<DynamicTeam>(std::move(lead), root, goal, factory, progress);
}
} // namespace agent::hosts::organization
