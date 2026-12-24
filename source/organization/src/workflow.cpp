#include "agent/organization/workflow.h"

#include <algorithm>
#include <iterator>
#include <set>
#include <stdexcept>
#include <string_view>
#include <utility>

#include <nlohmann/json.hpp>

namespace agent::organization
{
using orchestration::Admission;
using orchestration::CommandResult;
using orchestration::CommandStatus;
using orchestration::Reaction;
using Json = nlohmann::json;

namespace
{
struct Membership
{
    std::string role;
};

struct Methods
{
    std::set<std::string> names;
};

orchestration::WorldLimits Limits()
{
    // 一次能力事件可以唤醒全部工单，给每单预留走完整条流程的预算。
    orchestration::WorldLimits limits;
    limits.max_descendants = Workflow::MaxOrders * Workflow::MaxSteps;
    return limits;
}

bool ValidId(const std::string& id)
{
    return !id.empty() && id.size() <= 128 &&
           id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-") ==
               std::string::npos;
}

Json ParseAnswer(const std::string& raw)
{
    // 解析器会把原始 NUL 当作输入结尾，重复键则只保留末值。允许端点附带额外字段，
    // 但顶层键数必须与解析后保持一致，不能让后写入的批准覆盖拒绝。
    if (raw.find('\0') != std::string::npos)
    {
        return {};
    }
    std::size_t keys = 0;
    auto answer = Json::parse(
        raw,
        [&](int depth, Json::parse_event_t event, Json&)
        {
            if (depth == 1 && event == Json::parse_event_t::key)
            {
                ++keys;
            }
            return true;
        },
        false);
    if (!answer.is_object() || answer.size() != keys)
    {
        return {};
    }
    return answer;
}

} // namespace

bool Workflow::ValidEvidence(std::string_view text)
{
    if (text.size() > Workflow::MaxEvidenceBytes || text.find('\0') != std::string_view::npos)
    {
        return false;
    }
    // JSON 已经校验 UTF-8。按完整字符跳过空白，仅用于判空，不改写原始凭据。
    constexpr std::string_view spaces[] = {"\u0085", "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003",
                                           "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009", "\u200a",
                                           "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff"};
    while (!text.empty())
    {
        const auto first = text.find_first_not_of(" \t\r\n\f\v");
        if (first == std::string_view::npos)
        {
            return false;
        }
        text.remove_prefix(first);
        const auto space = std::ranges::find_if(spaces,
                                                [&](std::string_view token)
                                                {
                                                    return text.starts_with(token);
                                                });
        if (space == std::end(spaces))
        {
            return true;
        }
        text.remove_prefix(space->size());
    }
    return false;
}

void Workflow::Validate(const std::vector<Step>& steps)
{
    if (steps.empty() || steps.size() > MaxSteps)
    {
        throw std::invalid_argument("workflow requires 1 to 8 steps");
    }
    std::set<std::string> names;
    std::set<std::string> actions;
    std::set<std::string> assigned;
    std::map<std::string, std::set<std::string>> roles;
    for (std::size_t i = 0; i < steps.size(); ++i)
    {
        const auto& step = steps[i];
        if (!ValidId(step.name) || !ValidId(step.role) || !ValidId(step.action) || !ValidId(step.decision) ||
            step.decision == "reject")
        {
            throw std::invalid_argument("invalid workflow step, role, action or decision");
        }
        if (!names.insert(step.name).second || !actions.insert(step.action).second)
        {
            throw std::invalid_argument("duplicate workflow step name or action");
        }
        if (i != 0 && step.requires_method)
        {
            throw std::invalid_argument("only the first workflow step can require a method");
        }
        const std::set<std::string> members(step.members.begin(), step.members.end());
        if (members.empty() || members.contains("") || members.size() != step.members.size())
        {
            throw std::invalid_argument("expected distinct non-empty members for each role");
        }
        const auto [entry, inserted] = roles.try_emplace(step.role, members);
        if (!inserted)
        {
            if (entry->second != members)
            {
                throw std::invalid_argument("inconsistent member pool for reused role");
            }
            continue;
        }
        for (const auto& member : members)
        {
            if (!assigned.insert(member).second)
            {
                throw std::invalid_argument("a member cannot occupy multiple roles");
            }
        }
    }
}

Workflow::Workflow(std::vector<Step> steps, orchestration::AgentWorld::Post post, std::chrono::milliseconds timeout,
                   std::string default_order)
    : m_steps(std::move(steps))
    , m_timeout(timeout)
    , m_world(std::move(post), Limits())
{
    Validate(m_steps);
    auto& entities = m_world.Entities();
    std::set<std::string> created;
    for (const auto& step : m_steps)
    {
        if (!created.insert(step.role).second)
        {
            continue;
        }
        for (const auto& id : step.members)
        {
            const auto member = entities.Create(id);
            entities.Set(member, Membership{step.role});
            if (step.requires_method)
            {
                entities.Set(member, Methods{});
            }
        }
    }

    if (!default_order.empty())
    {
        m_world.Subscribe<DeliverySubmitted>(
            [this, default_order](const DeliverySubmitted& event)
            {
                return Submit(default_order, event);
            });
        m_world.Subscribe<DeliveryWithdrawn>(
            [this, default_order](const DeliveryWithdrawn& event)
            {
                return Withdraw(default_order, event.revision);
            });
    }
    m_world.Subscribe<OrderSubmitted>(
        [this](const OrderSubmitted& event)
        {
            return Submit(event.order, event.delivery);
        });
    m_world.Subscribe<OrderWithdrawn>(
        [this](const OrderWithdrawn& event)
        {
            return Withdraw(event.order, event.revision);
        });
    m_world.Subscribe<MethodAvailable>(
        [this](const MethodAvailable& event)
        {
            return UpdateMethod(event.agent, event.method, true);
        });
    m_world.Subscribe<MethodUnavailable>(
        [this](const MethodUnavailable& event)
        {
            return UpdateMethod(event.agent, event.method, false);
        });
    m_world.Subscribe<CommandResult>(
        [this](const CommandResult& result)
        {
            return Refresh(&result);
        });
}

orchestration::AgentWorld& Workflow::World()
{
    return m_world;
}

const std::vector<Step>& Workflow::Steps() const
{
    return m_steps;
}

const std::string& Workflow::Evidence(const std::string& id) const
{
    static const std::string empty;
    const auto found = m_orders.find(id);
    return found == m_orders.end() ? empty : found->second.evidence;
}

std::optional<OrderSnapshot> Workflow::LookupOrder(const std::string& id) const
{
    const auto found = m_orders.find(id);
    if (found == m_orders.end())
    {
        return std::nullopt;
    }
    const auto& order = found->second;
    return OrderSnapshot{order.delivery, order.stage, order.step, order.active, order.assignee.id, order.evidence};
}

std::map<std::string, std::vector<std::string>> Workflow::AvailableMethods() const
{
    std::map<std::string, std::vector<std::string>> snapshot;
    const auto& entities = m_world.Entities();
    for (const auto& member : entities.Query<Membership, Methods>())
    {
        const auto methods = entities.Read<Methods>(member);
        snapshot[member.id].assign(methods->names.begin(), methods->names.end());
    }
    return snapshot;
}

Reaction Workflow::Submit(const std::string& id, const DeliverySubmitted& delivery)
{
    if (id.empty() || delivery.revision <= 0 || delivery.author.empty() || delivery.artifact.empty() ||
        (m_steps.front().requires_method && delivery.method.empty()) ||
        (m_orders.size() >= MaxOrders && !m_orders.contains(id)))
    {
        return Reaction::Rejected;
    }
    for (const auto& step : m_steps)
    {
        if (step.independent && step.members.size() == 1 && step.members.front() == delivery.author)
        {
            return Reaction::Rejected;
        }
    }
    auto& order = m_orders[id];
    if (delivery.revision < order.delivery.revision)
    {
        return Reaction::Applied;
    }
    if (delivery.revision == order.delivery.revision)
    {
        return delivery == order.delivery ? Reaction::Applied : Reaction::Rejected;
    }
    Invalidate(id, order);
    order.delivery = delivery;
    order.step = 0;
    order.stage = Stage::Waiting;
    order.attempt = 1;
    m_waiting.push_back(id);
    return Refresh();
}

Reaction Workflow::Withdraw(const std::string& id, int revision)
{
    const auto found = m_orders.find(id);
    // 终态不可被迟到的撤回覆盖。同一修订反复撤回也不能产生新的取消请求。
    if (found != m_orders.end() && found->second.delivery.revision == revision &&
        (found->second.stage == Stage::Waiting || found->second.stage == Stage::Running))
    {
        Invalidate(id, found->second);
        found->second.stage = Stage::Withdrawn;
    }
    return Reaction::Applied;
}

void Workflow::Invalidate(const std::string& id, Order& order)
{
    std::erase(m_waiting, id);
    if (!order.active.empty())
    {
        m_world.Cancel(order.active);
        order.active.clear();
    }
    order.assignee = {};
    order.prerequisite.clear();
    order.evidence.clear();
}

Reaction Workflow::UpdateMethod(const std::string& agent, const std::string& method, bool available)
{
    auto& entities = m_world.Entities();
    for (const auto& member : entities.Query<Membership, Methods>())
    {
        if (member.id != agent || method.empty())
        {
            continue;
        }
        auto methods = entities.Read<Methods>(member).value();
        if (available)
        {
            if (methods.names.size() >= MaxMethods && !methods.names.contains(method))
            {
                return Reaction::Rejected;
            }
            methods.names.insert(method);
        }
        else
        {
            methods.names.erase(method);
        }
        entities.Set(member, std::move(methods));
        return Refresh();
    }
    return Reaction::Rejected;
}

bool Workflow::Eligible(const Order& order, const Entity& member) const
{
    const auto& step = m_steps[order.step];
    const auto& entities = m_world.Entities();
    const auto membership = entities.Read<Membership>(member);
    if (!membership || membership->role != step.role || (step.independent && member.id == order.delivery.author))
    {
        return false;
    }
    if (!step.requires_method)
    {
        return true;
    }
    const auto methods = entities.Read<Methods>(member);
    return methods && methods->names.contains(order.delivery.method);
}

Reaction Workflow::Refresh(const CommandResult* result)
{
    auto reaction = Reaction::Applied;
    for (auto& [id, order] : m_orders)
    {
        if (order.stage != Stage::Running)
        {
            continue;
        }
        if (m_steps[order.step].requires_method && !Eligible(order, order.assignee))
        {
            // 撤销认领后换用新尝试 ID，旧结果不能解锁下一步。
            Invalidate(id, order);
            ++order.attempt;
            order.stage = Stage::Waiting;
            m_waiting.push_back(id);
        }
        else if (result && order.active == result->id && Handle(id, order, *result) == Reaction::Rejected)
        {
            reaction = Reaction::Rejected;
        }
    }

    // 按各步骤进入等待队列的先后尝试派单。容量不足时保留前一步凭据，等待下一次完成。
    std::erase_if(m_waiting,
                  [&](const std::string& id)
                  {
                      auto& order = m_orders.at(id);
                      if (Assign(id, order) == Reaction::Rejected)
                      {
                          reaction = Reaction::Rejected;
                      }
                      return order.stage != Stage::Waiting;
                  });
    return reaction;
}

Reaction Workflow::Assign(const std::string& id, Order& order)
{
    const auto& step = m_steps[order.step];
    auto key = id + "/" + std::to_string(order.delivery.revision) + "/" + step.action;
    if (order.attempt > 1)
    {
        key += "/" + std::to_string(order.attempt);
    }

    std::string payload;
    bool full = false;
    bool unavailable = false;
    for (const auto& member : m_world.Entities().Query<Membership>())
    {
        if (!Eligible(order, member))
        {
            continue;
        }
        if (payload.empty())
        {
            Json input;
            input["order"] = id;
            input["revision"] = order.delivery.revision;
            input["artifact"] = order.delivery.artifact;
            input["method"] = order.delivery.method;
            input["action"] = step.action;
            input["evidence"] = order.prerequisite;
            try
            {
                payload = input.dump();
            }
            catch (const Json::exception&)
            {
                // 单张工单的无效文本不能中断同次唤醒中的其他派单。
                order.stage = Stage::Failed;
                return Reaction::Rejected;
            }
        }
        const auto admission = m_world.Submit({key, member.id, payload, m_timeout}, member);
        if (admission == Admission::Full)
        {
            full = true;
            continue;
        }
        if (admission == Admission::UnknownTarget)
        {
            unavailable = true;
            continue;
        }
        if (admission != Admission::Accepted)
        {
            order.stage = Stage::Failed;
            return Reaction::Rejected;
        }
        order.active = key;
        order.assignee = member;
        order.stage = Stage::Running;
        order.prerequisite.clear();
        return Reaction::Applied;
    }
    if (full || (step.requires_method && !unavailable))
    {
        return Reaction::Applied;
    }
    order.stage = Stage::Failed;
    return Reaction::Rejected;
}

Reaction Workflow::Handle(const std::string& id, Order& order, const CommandResult& result)
{
    order.active.clear();
    Json answer;
    if (result.status == CommandStatus::Succeeded && Eligible(order, order.assignee))
    {
        answer = ParseAnswer(result.Content());
    }
    if (!answer.is_object() || answer["order"] != id || !answer["revision"].is_number_integer() ||
        answer["revision"] != order.delivery.revision || answer["artifact"] != order.delivery.artifact ||
        !answer["evidence"].is_string() || !ValidEvidence(answer["evidence"].get_ref<const std::string&>()))
    {
        order.stage = Stage::Failed;
        return Reaction::Rejected;
    }

    const auto& evidence = answer["evidence"].get_ref<const std::string&>();
    if (answer["decision"] == "reject")
    {
        order.stage = Stage::Rejected;
        order.evidence = evidence;
        return Reaction::Applied;
    }
    if (answer["decision"] != m_steps[order.step].decision)
    {
        order.stage = Stage::Failed;
        return Reaction::Rejected;
    }
    if (order.step + 1 == m_steps.size())
    {
        order.stage = Stage::Done;
        order.evidence = evidence;
        return Reaction::Applied;
    }

    ++order.step;
    order.stage = Stage::Waiting;
    order.attempt = 1;
    order.prerequisite = evidence;
    order.assignee = {};
    m_waiting.push_back(id);
    return Reaction::Applied;
}

} // namespace agent::organization
