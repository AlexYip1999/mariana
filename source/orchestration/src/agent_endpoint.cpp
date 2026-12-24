#include "agent/orchestration/agent_endpoint.h"

#include <algorithm>
#include <utility>

#include "agent/runtime/execution_id.h"

namespace agent::orchestration
{
namespace
{

class RuntimeEndpoint final : public AgentEndpoint
{
  public:
    explicit RuntimeEndpoint(std::unique_ptr<runtime::Agent> agent)
        : m_agent(std::move(agent))
    {}

    EndpointResult Execute(const EndpointRequest& request) override
    {
        runtime::RunOptions options;
        options.run_id = runtime::ExecutionId::NewRun();
        options.stop_token = request.stop;
        options.timeout = std::min(request.timeout, std::chrono::milliseconds(m_agent->Profile().turn_timeout_ms));

        EndpointResult result;
        result.turn = m_agent->Send(request.input, options);
        const auto& turn = *result.turn;
        result.content = turn.content;
        result.error = turn.error;
        if (turn.error_code == runtime::RunErrorCode::DeadlineExceeded)
        {
            result.status = EndpointStatus::Expired;
        }
        else if (turn.status == runtime::RunStatus::Cancelled)
        {
            result.status = EndpointStatus::Cancelled;
        }
        else if (turn.Ok())
        {
            result.status = EndpointStatus::Succeeded;
        }
        return result;
    }

  private:
    std::unique_ptr<runtime::Agent> m_agent;
};

} // namespace

std::unique_ptr<AgentEndpoint> MakeRuntimeEndpoint(std::unique_ptr<runtime::Agent> agent)
{
    if (!agent)
    {
        return nullptr;
    }
    return std::make_unique<RuntimeEndpoint>(std::move(agent));
}

} // namespace agent::orchestration
