#pragma once

#include <any>
#include <chrono>
#include <concepts>
#include <cstddef>
#include <functional>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <typeindex>
#include <utility>
#include <vector>

#include "agent/orchestration/agent_endpoint.h"
#include "agent/orchestration/entity_store.h"

namespace agent::orchestration
{

enum class Admission
{
    Accepted,
    Duplicate,
    Conflict,
    Full,
    BudgetExceeded,
    UnknownTarget,
    Invalid,
    Closed
};

enum class CommandStatus
{
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Expired,
    Superseded
};

struct Command
{
    // 由宿主提供稳定的业务幂等键。返工时换键，重投时沿用原键。
    std::string id;
    std::string target;
    std::string input;
    std::chrono::milliseconds timeout{30000};

    bool operator==(const Command&) const = default;
};

struct CommandResult
{
    std::string id;
    std::string target;
    CommandStatus status = CommandStatus::Queued;
    // 未进入 Send 的命令可能没有模型回合。
    std::optional<runtime::AgentRunResult> turn;
    std::string error;
    std::optional<Entity> subject;
    std::string output;
    std::optional<NativeTeamReceipt> native_team = {};
    std::vector<std::string> delegated;
    // Approved supervisor decisions from the managed endpoint, separate from the final answer.
    std::string coordination;

    // 业务层统一读取回答。原生回合仍然可以通过 turn 检查。
    const std::string& Content() const
    {
        return turn ? turn->content : output;
    }

    bool Pending() const;
};

// Retry 仅重试返回该值的订阅者。处理器须在提交副作用前决定是否等待。
enum class Reaction
{
    Applied,
    Retry,
    Rejected
};

struct DeliveryReport
{
    std::size_t pending = 0;
    std::size_t applied = 0;
    std::size_t failed = 0;
    std::string last_error;
};

struct WorldLimits
{
    std::size_t max_in_flight = 4;
    std::size_t max_waiting_per_session = 16;
    // 独立限额，包含活跃记录。容量不足时只淘汰已经完成投递的最旧记录。
    std::size_t max_commands = 1024;
    std::size_t max_events = 1024;
    std::size_t max_delivery_attempts = 16;
    // 同一根事件或命令的所有回调共享派生额度。0 表示禁止派生。
    std::size_t max_descendants = 64;
};

/// 由宿主线程独占。只有传给 Post 的 Job 可在其他线程上执行。
/// Post 必须非阻塞。返回 true 表示接管且保证执行一次，false 表示暂时满载且未接管。
class AgentWorld
{
    using Rule = std::function<Reaction(const std::any&)>;

  public:
    using Job = std::function<void()>;
    using Post = std::function<bool(Job)>;
    using Clock = std::chrono::steady_clock;
    using Now = std::function<Clock::time_point()>;

    explicit AgentWorld(Post post, WorldLimits limits = {}, Now now = Clock::now);
    ~AgentWorld();

    AgentWorld(const AgentWorld&) = delete;
    AgentWorld& operator=(const AgentWorld&) = delete;

    EntityStore& Entities();
    const EntityStore& Entities() const;

    // 每个目标键绑定一个独立会话。宿主可以为同一岗位绑定多个工单会话。
    bool Bind(std::string target, std::unique_ptr<runtime::Agent> agent);
    bool BindEndpoint(std::string target, std::unique_ptr<AgentEndpoint> endpoint);

    // 静止时用完整的新会话集合替换旧集合。预检失败时原集合不变。
    struct Binding
    {
        std::string target;
        std::unique_ptr<runtime::Agent> agent;
    };

    bool ReplaceBindings(std::vector<Binding> bindings);

    struct EndpointBinding
    {
        std::string target;
        std::unique_ptr<AgentEndpoint> endpoint;
    };

    bool ReplaceEndpoints(std::vector<EndpointBinding> bindings);
    Admission Submit(Command command);
    Admission Submit(Command command, Entity subject);
    bool Cancel(const std::string& command_id);
    std::optional<CommandResult> Lookup(const std::string& command_id) const;

    // 忽略返回值时订阅仍有效。只允许在 Pump 之间增删订阅。
    class Subscription
    {
        friend class AgentWorld;
        std::type_index type{typeid(void)};
        std::weak_ptr<Rule> rule;
    };

    bool Unsubscribe(const Subscription& handle);

    template <typename T> Subscription Subscribe(std::function<Reaction(const T&)> rule)
    {
        if (!rule)
        {
            throw std::invalid_argument("empty reaction");
        }
        return AddRule(typeid(T),
                       [rule = std::move(rule)](const std::any& value)
                       {
                           return rule(std::any_cast<const T&>(value));
                       });
    }

    template <std::equality_comparable T>
        requires(!std::same_as<T, CommandResult>)
    Admission Publish(std::string event_id, T event)
    {
        return PublishValue(std::move(event_id), std::move(event),
                            [](const std::any& a, const std::any& b)
                            {
                                return std::any_cast<const T&>(a) == std::any_cast<const T&>(b);
                            });
    }

    std::optional<DeliveryReport> EventReport(const std::string& event_id) const;
    std::optional<DeliveryReport> ResultReport(const std::string& command_id) const;

    // 每个工作项为一次事件分发、完成处理或派单。派生事件最早下一批处理。
    std::size_t Pump(std::size_t budget = 64);
    bool Idle() const;
    // 停止接收并请求取消。在宿主继续执行已接管的 Job 和 Pump，直到 Idle。
    void Close();

  private:
    using Equal = bool (*)(const std::any&, const std::any&);
    Subscription AddRule(std::type_index type, Rule rule);
    Admission SubmitImpl(Command command, std::optional<Entity> subject);
    Admission PublishValue(std::string id, std::any payload, Equal equal);

    struct State;
    std::unique_ptr<State> m_state;
};

} // namespace agent::orchestration
