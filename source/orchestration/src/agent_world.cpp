#include "agent/orchestration/agent_world.h"

#include <algorithm>
#include <atomic>
#include <deque>
#include <limits>
#include <mutex>
#include <set>
#include <unordered_map>
#include <variant>
#include <vector>

namespace agent::orchestration
{

bool CommandResult::Pending() const
{
    return status == CommandStatus::Queued || status == CommandStatus::Running;
}

namespace
{
using Clock = AgentWorld::Clock;
using Rule = std::function<Reaction(const std::any&)>;

struct Publication
{
    std::string id;
    std::any value;
    std::vector<std::shared_ptr<Rule>> recipients;
    DeliveryReport report;
    std::size_t attempts = 0;
    std::shared_ptr<std::size_t> remaining;
};

struct Completion
{
    std::string id;
    EndpointResult result;
};

using Input = std::variant<std::shared_ptr<Publication>, Completion>;

// 外部事件与 worker 返回值共用入队顺序。完成记录由命令名额覆盖，不占外部事件名额。
class Inbox
{
  public:
    void Push(Input input)
    {
        std::lock_guard lock(m_mutex);
        m_inputs.emplace_back(std::move(input));
    }

    std::size_t Size() const
    {
        std::lock_guard lock(m_mutex);
        return m_inputs.size();
    }

    Input Pop()
    {
        std::lock_guard lock(m_mutex);
        auto item = std::move(m_inputs.front());
        m_inputs.pop_front();
        return item;
    }

  private:
    mutable std::mutex m_mutex;
    std::deque<Input> m_inputs;
};

// 受理时保留记录与幂等键。只有通知已结束的条目才进入可淘汰队列。
template <typename T> struct Journal
{
    std::unordered_map<std::string, std::shared_ptr<T>> entries;
    std::deque<std::string> finished;

    std::shared_ptr<T> Find(const std::string& id) const
    {
        auto it = entries.find(id);
        return it == entries.end() ? nullptr : it->second;
    }

    bool Reserve(std::size_t limit, bool dispatching)
    {
        while (entries.size() >= limit && !finished.empty())
        {
            entries.erase(finished.front());
            finished.pop_front();
        }
        // 即使只有一个名额，也允许正在投递的终态把名额移交给一个后继。
        return entries.size() < limit || (dispatching && entries.size() == limit);
    }
};

struct Ticket
{
    Command command;
    CommandResult result;
    std::stop_token lifetime;
    Clock::time_point deadline;
    std::stop_source stop;
    std::shared_ptr<std::atomic<bool>> returned = std::make_shared<std::atomic<bool>>(false);
    std::optional<CommandStatus> stop_reason;
    std::shared_ptr<Publication> notification;
};

struct SessionQueue
{
    std::shared_ptr<AgentEndpoint> endpoint;
    std::deque<std::shared_ptr<Ticket>> waiting;
    bool busy = false;
    bool ready = false;
};

Completion Execute(AgentEndpoint& endpoint, const Command& command, Clock::time_point deadline,
                   const AgentWorld::Now& now, std::stop_token token)
{
    Completion out;
    out.id = command.id;
    try
    {
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now());
        if (token.stop_requested())
        {
            out.result.status = EndpointStatus::Cancelled;
        }
        else if (remaining.count() <= 0)
        {
            out.result.status = EndpointStatus::Expired;
        }
        else
        {
            out.result = endpoint.Execute({command.id, command.target, command.input, remaining, token});
        }
    }
    catch (const std::exception& ex)
    {
        out.result.error = ex.what();
    }
    catch (...)
    {
        out.result.error = "agent execution threw";
    }
    return out;
}

} // namespace

struct AgentWorld::State
{
    EntityStore entities;
    Post post;
    WorldLimits limits;
    Now now;
    std::shared_ptr<Inbox> inbox = std::make_shared<Inbox>();
    std::unordered_map<std::type_index, std::vector<std::shared_ptr<Rule>>> subscriptions;
    Journal<Publication> events;
    Journal<Ticket> commands;
    std::unordered_map<std::string, SessionQueue> sessions;
    std::deque<SessionQueue*> ready;
    std::set<std::pair<Clock::time_point, std::string>> deadlines;
    std::size_t running = 0;
    std::deque<std::shared_ptr<Publication>> retries;
    std::shared_ptr<std::size_t> chain;
    bool delivering_result = false;
    bool pumping = false;
    bool closed = false;

    std::shared_ptr<Publication> Snapshot(std::type_index type)
    {
        auto item = std::make_shared<Publication>();
        item->remaining = chain ? chain : std::make_shared<std::size_t>(limits.max_descendants);
        if (auto found = subscriptions.find(type); found != subscriptions.end())
        {
            item->recipients = found->second;
        }
        item->report.pending = item->recipients.size();
        return item;
    }

    void Deliver(const std::shared_ptr<Publication>& item)
    {
        chain = item->remaining;
        delivering_result = item->value.type() == typeid(CommandResult);
        ++item->attempts;
        auto& report = item->report;
        for (auto& rule : item->recipients)
        {
            if (!rule)
            {
                continue;
            }
            if (!*rule)
            {
                rule.reset();
                ++report.failed;
                --report.pending;
                report.last_error = "subscription removed";
                continue;
            }
            try
            {
                const Reaction reaction = (*rule)(item->value);
                if (reaction == Reaction::Retry && item->attempts < limits.max_delivery_attempts && !closed)
                {
                    continue;
                }
                if (reaction == Reaction::Applied)
                {
                    ++report.applied;
                }
                else
                {
                    ++report.failed;
                    report.last_error = reaction == Reaction::Retry ? "retry limit or shutdown" : "rejected";
                }
            }
            catch (const std::exception& ex)
            {
                ++report.failed;
                report.last_error = ex.what();
            }
            catch (...)
            {
                ++report.failed;
                report.last_error = "reaction threw";
            }
            rule.reset();
            --report.pending;
        }
        chain.reset();
        delivering_result = false;
        if (report.pending)
        {
            retries.push_back(item);
        }
        else if (item->value.type() == typeid(CommandResult))
        {
            commands.finished.push_back(std::any_cast<const CommandResult&>(item->value).id);
        }
        else
        {
            events.finished.push_back(item->id);
        }
    }

    void Wake(SessionQueue& queue)
    {
        if (!queue.busy && !queue.ready && !queue.waiting.empty())
        {
            queue.ready = true;
            ready.push_back(&queue);
        }
    }

    void Finish(Ticket& ticket, CommandStatus status)
    {
        deadlines.erase({ticket.deadline, ticket.command.id});
        ticket.result.status = status;
        ticket.notification->value = ticket.result;
        inbox->Push(ticket.notification);
    }

    bool Stop(Ticket& ticket, CommandStatus reason)
    {
        if (!ticket.result.Pending() || ticket.stop_reason || ticket.returned->load())
        {
            return false;
        }
        if (ticket.result.status == CommandStatus::Queued)
        {
            auto& queue = sessions.at(ticket.command.target);
            std::erase_if(queue.waiting,
                          [&](const auto& entry)
                          {
                              return entry.get() == &ticket;
                          });
            Finish(ticket, reason);
        }
        else
        {
            ticket.stop_reason = reason;
            deadlines.erase({ticket.deadline, ticket.command.id});
            ticket.stop.request_stop();
        }
        return true;
    }

    void Complete(Completion done)
    {
        auto ticket = commands.Find(done.id);
        auto& queue = sessions.at(ticket->command.target);
        auto& result = ticket->result;
        result.turn = std::move(done.result.turn);
        if (!result.turn)
        {
            result.output = std::move(done.result.content);
        }
        result.error = std::move(done.result.error);
        CommandStatus status = CommandStatus::Failed;
        if (ticket->lifetime.stop_requested())
        {
            status = CommandStatus::Superseded;
        }
        else if (ticket->stop_reason)
        {
            status = *ticket->stop_reason;
        }
        else if (now() >= ticket->deadline || done.result.status == EndpointStatus::Expired)
        {
            status = CommandStatus::Expired;
        }
        else if (done.result.status == EndpointStatus::Cancelled)
        {
            status = CommandStatus::Cancelled;
        }
        else if (done.result.status == EndpointStatus::Succeeded)
        {
            status = CommandStatus::Succeeded;
            result.native_team = std::move(done.result.native_team);
            result.delegated = std::move(done.result.delegated);
            result.coordination = std::move(done.result.coordination);
        }
        Finish(*ticket, status);
        --running;
        queue.busy = false;
        Wake(queue);
    }

    // 每次只取一个队首。Post 暂时饱和时保持原有票据，下次 Pump 再尝试。
    bool Dispatch()
    {
        auto& queue = *ready.front();
        ready.pop_front();
        queue.ready = false;
        if (queue.waiting.empty())
        {
            return true;
        }
        auto ticket = queue.waiting.front();
        if (ticket->lifetime.stop_requested() || ticket->deadline <= now())
        {
            Stop(*ticket, ticket->lifetime.stop_requested() ? CommandStatus::Superseded : CommandStatus::Expired);
            Wake(queue);
            return true;
        }
        std::weak_ptr<Inbox> destination = inbox;
        auto job = [destination, endpoint = queue.endpoint, command = ticket->command, deadline = ticket->deadline,
                    clock = now, stop = ticket->stop, lifetime = ticket->lifetime, returned = ticket->returned]()
        {
            // worker 只持停止信号，绝不跨线程读取实体表。已销毁时注册回调会立即请求停止。
            std::stop_callback cancel(lifetime,
                                      [source = stop]() mutable
                                      {
                                          source.request_stop();
                                      });
            auto result = Execute(*endpoint, command, deadline, clock, stop.get_token());
            returned->store(true);
            if (auto target = destination.lock())
            {
                target->Push(std::move(result));
            }
        };

        // 在交给宿主之前标记为在途，Post 中的取消或关闭不能移除队首。
        queue.busy = true;
        ticket->result.status = CommandStatus::Running;
        bool accepted = false;
        try
        {
            accepted = post(std::move(job));
        }
        catch (...)
        {
            ticket->result.error = "executor rejected job";
        }
        if (accepted)
        {
            queue.waiting.pop_front();
            ++running;
            return true;
        }
        queue.busy = false;
        if (ticket->stop_reason || !ticket->result.error.empty())
        {
            queue.waiting.pop_front();
            Finish(*ticket, ticket->stop_reason.value_or(CommandStatus::Failed));
        }
        else
        {
            ticket->result.status = CommandStatus::Queued;
        }
        Wake(queue);
        return !ticket->result.Pending();
    }

    std::size_t Pump(std::size_t budget)
    {
        if (pumping)
        {
            throw std::logic_error("AgentWorld::Pump cannot be nested");
        }

        struct Guard
        {
            bool& value;

            ~Guard()
            {
                value = false;
            }
        } guard{pumping};

        pumping = true;

        std::size_t used = 0;
        const auto retry_count = retries.size();
        // 只取入口时已有的记录。派生消息与待重试订阅保留到下一轮。
        const auto count = std::min(budget, inbox->Size());
        for (; used < count; ++used)
        {
            auto item = inbox->Pop();
            if (auto* event = std::get_if<std::shared_ptr<Publication>>(&item))
            {
                Deliver(*event);
            }
            else
            {
                Complete(std::move(std::get<Completion>(item)));
            }
        }
        while (used < budget && !deadlines.empty() && deadlines.begin()->first <= now())
        {
            auto ticket = commands.Find(deadlines.begin()->second);
            deadlines.erase(deadlines.begin());
            Stop(*ticket, CommandStatus::Expired);
            ++used;
        }
        while (used < budget && !ready.empty() && running < limits.max_in_flight)
        {
            ++used;
            if (!Dispatch())
            {
                break;
            }
        }
        // 重试不挤占首轮投递和工作派发，避免 Pump(1) 一直在重试已满的会话队列。
        for (std::size_t i = 0; i < retry_count && used < budget; ++i)
        {
            auto item = std::move(retries.front());
            retries.pop_front();
            Deliver(item);
            ++used;
        }
        return used;
    }
};

AgentWorld::AgentWorld(Post post, WorldLimits limits, Now now)
    : m_state(std::make_unique<State>())
{
    if (!post || !now || !limits.max_in_flight || !limits.max_waiting_per_session || !limits.max_commands ||
        !limits.max_events || !limits.max_delivery_attempts)
    {
        throw std::invalid_argument("invalid AgentWorld executor, clock or limits");
    }
    m_state->post = std::move(post);
    m_state->limits = limits;
    m_state->now = std::move(now);
}

AgentWorld::~AgentWorld()
{
    for (const auto& [id, ticket] : m_state->commands.entries)
    {
        if (ticket->result.status == CommandStatus::Running)
        {
            ticket->stop.request_stop();
        }
    }
}

EntityStore& AgentWorld::Entities()
{
    return m_state->entities;
}

const EntityStore& AgentWorld::Entities() const
{
    return m_state->entities;
}

bool AgentWorld::Bind(std::string target, std::unique_ptr<runtime::Agent> agent)
{
    return BindEndpoint(std::move(target), MakeRuntimeEndpoint(std::move(agent)));
}

bool AgentWorld::BindEndpoint(std::string target, std::unique_ptr<AgentEndpoint> endpoint)
{
    auto& state = *m_state;
    if (!endpoint || target.empty() || state.pumping || state.closed)
    {
        return false;
    }
    auto [it, ok] = state.sessions.try_emplace(std::move(target));
    if (ok)
    {
        it->second.endpoint = std::move(endpoint);
    }
    return ok;
}

bool AgentWorld::ReplaceBindings(std::vector<Binding> bindings)
{
    std::vector<EndpointBinding> endpoints;
    endpoints.reserve(bindings.size());
    for (auto& entry : bindings)
    {
        endpoints.push_back({std::move(entry.target), MakeRuntimeEndpoint(std::move(entry.agent))});
    }
    return ReplaceEndpoints(std::move(endpoints));
}

bool AgentWorld::ReplaceEndpoints(std::vector<EndpointBinding> bindings)
{
    if (bindings.empty() || m_state->closed || !Idle())
    {
        return false;
    }
    decltype(m_state->sessions) prepared;
    for (auto& entry : bindings)
    {
        if (entry.target.empty() || !entry.endpoint)
        {
            return false;
        }
        auto [it, inserted] = prepared.try_emplace(entry.target);
        if (!inserted)
        {
            return false;
        }
        it->second.endpoint = std::move(entry.endpoint);
    }
    m_state->sessions.swap(prepared);
    return true;
}

Admission AgentWorld::Submit(Command command)
{
    return SubmitImpl(std::move(command), std::nullopt);
}

Admission AgentWorld::Submit(Command command, Entity subject)
{
    return SubmitImpl(std::move(command), std::move(subject));
}

Admission AgentWorld::SubmitImpl(Command command, std::optional<Entity> subject)
{
    auto& state = *m_state;
    if (state.closed)
    {
        return Admission::Closed;
    }
    if (command.id.empty() || command.input.empty() || command.timeout.count() <= 0 ||
        command.timeout > std::chrono::milliseconds(std::numeric_limits<int>::max()))
    {
        return Admission::Invalid;
    }
    if (subject && !state.entities.Alive(*subject))
    {
        return Admission::Invalid;
    }
    if (auto old = state.commands.Find(command.id))
    {
        return old->command == command && old->result.subject == subject ? Admission::Duplicate : Admission::Conflict;
    }
    auto found = state.sessions.find(command.target);
    if (found == state.sessions.end())
    {
        return Admission::UnknownTarget;
    }
    if (state.chain && !*state.chain)
    {
        return Admission::BudgetExceeded;
    }
    auto& queue = found->second;
    if (queue.waiting.size() >= state.limits.max_waiting_per_session ||
        !state.commands.Reserve(state.limits.max_commands, state.delivering_result))
    {
        return Admission::Full;
    }
    auto ticket = std::make_shared<Ticket>();
    if (subject)
    {
        ticket->lifetime = state.entities.Lifetime(*subject);
        ticket->result.subject = std::move(subject);
    }
    ticket->deadline = state.now() + command.timeout;
    ticket->result.id = command.id;
    ticket->result.target = command.target;
    ticket->notification = state.Snapshot(typeid(CommandResult));
    ticket->command = std::move(command);
    state.commands.entries.emplace(ticket->command.id, ticket);
    state.deadlines.emplace(ticket->deadline, ticket->command.id);
    if (state.chain)
    {
        --*state.chain;
    }
    queue.waiting.push_back(ticket);
    state.Wake(queue);
    return Admission::Accepted;
}

bool AgentWorld::Cancel(const std::string& id)
{
    auto ticket = m_state->commands.Find(id);
    return ticket && m_state->Stop(*ticket, CommandStatus::Cancelled);
}

std::optional<CommandResult> AgentWorld::Lookup(const std::string& id) const
{
    auto ticket = m_state->commands.Find(id);
    return ticket ? std::optional(ticket->result) : std::nullopt;
}

AgentWorld::Subscription AgentWorld::AddRule(std::type_index type, Rule rule)
{
    if (m_state->pumping || m_state->closed)
    {
        throw std::logic_error("subscribe between batches on an open world");
    }
    auto entry = std::make_shared<Rule>(std::move(rule));
    m_state->subscriptions[type].push_back(entry);
    Subscription handle;
    handle.type = type;
    handle.rule = entry;
    return handle;
}

bool AgentWorld::Unsubscribe(const Subscription& handle)
{
    auto entry = handle.rule.lock();
    auto found = m_state->subscriptions.find(handle.type);
    if (m_state->pumping || !entry || found == m_state->subscriptions.end() || std::erase(found->second, entry) == 0)
    {
        return false;
    }
    if (found->second.empty())
    {
        m_state->subscriptions.erase(found);
    }
    // 快照只保留旧槽位，释放回调捕获的宿主资源。补投不会转给同类型的新规则。
    *entry = nullptr;
    return true;
}

Admission AgentWorld::PublishValue(std::string id, std::any payload, Equal equal)
{
    auto& state = *m_state;
    if (state.closed)
    {
        return Admission::Closed;
    }
    if (id.empty() || !payload.has_value() || payload.type() == typeid(CommandResult))
    {
        return Admission::Invalid;
    }
    if (auto old = state.events.Find(id))
    {
        return old->value.type() == payload.type() && equal(old->value, payload) ? Admission::Duplicate
                                                                                 : Admission::Conflict;
    }
    if (state.chain && !*state.chain)
    {
        return Admission::BudgetExceeded;
    }
    if (!state.events.Reserve(state.limits.max_events, state.chain && !state.delivering_result))
    {
        return Admission::Full;
    }
    auto item = state.Snapshot(payload.type());
    item->id = std::move(id);
    item->value = std::move(payload);
    state.events.entries.emplace(item->id, item);
    if (state.chain)
    {
        --*state.chain;
    }
    state.inbox->Push(item);
    return Admission::Accepted;
}

std::optional<DeliveryReport> AgentWorld::EventReport(const std::string& id) const
{
    auto event = m_state->events.Find(id);
    return event ? std::optional(event->report) : std::nullopt;
}

std::optional<DeliveryReport> AgentWorld::ResultReport(const std::string& id) const
{
    auto ticket = m_state->commands.Find(id);
    return ticket ? std::optional(ticket->notification->report) : std::nullopt;
}

std::size_t AgentWorld::Pump(std::size_t budget)
{
    return m_state->Pump(budget);
}

bool AgentWorld::Idle() const
{
    return !m_state->pumping && m_state->running == 0 && m_state->ready.empty() && m_state->retries.empty() &&
           m_state->inbox->Size() == 0;
}

void AgentWorld::Close()
{
    if (!m_state->closed)
    {
        m_state->closed = true;
        for (const auto& [id, ticket] : m_state->commands.entries)
        {
            m_state->Stop(*ticket, CommandStatus::Cancelled);
        }
    }
}

} // namespace agent::orchestration
