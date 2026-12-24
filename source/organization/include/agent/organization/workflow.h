#pragma once

#include <chrono>
#include <cstddef>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "agent/orchestration/agent_world.h"

namespace agent::organization
{

// 同一岗位可在不同阶段复用。independent 禁止提交者自己承担该步骤。
struct Step
{
    std::string name;
    std::string role;
    std::string action;
    std::string decision;
    std::vector<std::string> members;
    bool requires_method = false;
    bool independent = true;
};

struct DeliverySubmitted
{
    int revision;
    std::string author;
    std::string method;
    std::string artifact;
    bool operator==(const DeliverySubmitted&) const = default;
};

struct MethodAvailable
{
    std::string agent;
    std::string method;
    bool operator==(const MethodAvailable&) const = default;
};

struct MethodUnavailable
{
    std::string agent;
    std::string method;
    bool operator==(const MethodUnavailable&) const = default;
};

struct DeliveryWithdrawn
{
    int revision;
    bool operator==(const DeliveryWithdrawn&) const = default;
};

struct OrderSubmitted
{
    std::string order;
    DeliverySubmitted delivery;
    bool operator==(const OrderSubmitted&) const = default;
};

struct OrderWithdrawn
{
    std::string order;
    int revision;
    bool operator==(const OrderWithdrawn&) const = default;
};

enum class Stage
{
    Waiting,
    Running,
    Done,
    Rejected,
    Withdrawn,
    Failed
};

struct OrderSnapshot
{
    DeliverySubmitted delivery;
    Stage stage;
    // 始终是 Steps() 的有效下标，终态保留最后处理的步骤。
    std::size_t step;
    std::string active;
    std::string assignee;
    std::string evidence;
};

// 由宿主线程独占。通过 World 发布事件和绑定端点，Workflow 负责任务分配与交付验收。
class Workflow
{
  public:
    static constexpr std::size_t MaxSteps = 8;
    static constexpr std::size_t MaxOrders = 32;
    static constexpr std::size_t MaxMethods = 128;
    // 按 JSON 解码后实际交接的 UTF-8 字节计量，兼容 64 KiB 的拟单结果。
    static constexpr std::size_t MaxEvidenceBytes = 65536;
    static bool ValidEvidence(std::string_view text);

    // 指定默认工单后，额外接收不带工单名的 DeliverySubmitted 和 DeliveryWithdrawn 事件。
    Workflow(std::vector<Step> steps, orchestration::AgentWorld::Post post,
             std::chrono::milliseconds timeout = orchestration::Command{}.timeout, std::string default_order = {});

    static void Validate(const std::vector<Step>& steps);
    orchestration::AgentWorld& World();
    const std::vector<Step>& Steps() const;
    std::optional<OrderSnapshot> LookupOrder(const std::string& id) const;
    const std::string& Evidence(const std::string& id) const;
    std::map<std::string, std::vector<std::string>> AvailableMethods() const;

  private:
    using Reaction = orchestration::Reaction;
    using Entity = orchestration::Entity;

    struct Order
    {
        DeliverySubmitted delivery{};
        Stage stage = Stage::Waiting;
        std::size_t step = 0;
        std::string active;
        Entity assignee;
        std::string evidence;
        std::string prerequisite;
        unsigned attempt = 1;
    };

    Reaction Submit(const std::string& id, const DeliverySubmitted& delivery);
    Reaction Withdraw(const std::string& id, int revision);
    Reaction UpdateMethod(const std::string& agent, const std::string& method, bool available);
    bool Eligible(const Order& order, const Entity& member) const;
    Reaction Refresh(const orchestration::CommandResult* result = nullptr);
    Reaction Assign(const std::string& id, Order& order);
    Reaction Handle(const std::string& id, Order& order, const orchestration::CommandResult& result);
    void Invalidate(const std::string& id, Order& order);

    std::vector<Step> m_steps;
    std::chrono::milliseconds m_timeout;
    std::map<std::string, Order> m_orders;
    std::vector<std::string> m_waiting;
    orchestration::AgentWorld m_world;
};

} // namespace agent::organization
